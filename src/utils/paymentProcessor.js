import { ContainerBuilder, MessageFlags, SeparatorBuilder, TextDisplayBuilder } from 'discord.js';
import { upsertChargeLog } from './paymentLogger.js';
import { markDepositReplyCompleted } from './depositReplyEditor.js';
import {
  extractDepositAmount,
  getAutoChargeWindowCutoff,
  matchesSenderName,
} from './autoChargeMatcher.js';

function formatAmount(value) {
  return Number(value || 0).toLocaleString('ko-KR');
}

async function expireStalePendingPayments(prisma, amount, cutoff) {
  const result = await prisma.payment.updateMany({
    where: {
      type: 'AUTO',
      status: 'PENDING',
      amount,
      createdAt: { lt: cutoff },
    },
    data: {
      status: 'EXPIRED',
      expired: true,
    },
  });

  return result.count;
}

async function completeAutoCharge(prisma, candidate, cutoff) {
  return prisma.$transaction(async (tx) => {
    const claimResult = await tx.payment.updateMany({
      where: {
        id: candidate.id,
        userId: candidate.userId,
        type: 'AUTO',
        status: 'PENDING',
        amount: candidate.amount,
        createdAt: { gte: cutoff },
      },
      data: {
        status: 'COMPLETED',
      },
    });

    if (claimResult.count !== 1) {
      return null;
    }

    // modalHandler.js에서 User를 미리 upsert해두는 게 정석 경로지만,
    // 레거시 Payment나 다른 경로로 생성된 케이스까지 방어하기 위해
    // 여기서도 update 대신 upsert를 사용한다 (P2025 방지 최종 안전망).
    await tx.user.upsert({
      where: { id: candidate.userId },
      update: {
        balance: { increment: candidate.points },
      },
      create: {
        id: candidate.userId,
        username: candidate.senderName || 'Unknown',
        balance: candidate.points,
        totalSpent: 0,
        blacklisted: false,
      },
    });

    return {
      ...candidate,
      status: 'COMPLETED',
      updatedAt: new Date(),
    };
  });
}

function sendAutoChargeDm(payment) {
  if (typeof global.sendUserDM !== 'function') {
    return;
  }

  const container = new ContainerBuilder()
    .setAccentColor(0x00FF00)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent('## 자동충전 완료'),
    )
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '입금이 정상 확인되어 자동충전이 완료되었습니다.\n\n' +
        `**입금자명:** <code>${payment.senderName}</code>\n` +
        `**충전 포인트:** <code>+${formatAmount(payment.points)}P</code>`,
      ),
    );

  return global.sendUserDM(payment.userId, {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
  });
}

let autoChargeQueue = Promise.resolve();
let autoChargeNotificationQueue = Promise.resolve();

function enqueueAutoChargeNotification(payment, deps) {
  const task = autoChargeNotificationQueue.then(async () => {
    try {
      await upsertChargeLog(deps.client, deps.prisma, payment);
      await sendAutoChargeDm(payment);
      await markDepositReplyCompleted(payment, deps.client);
    } catch (error) {
      console.error(`[auto-charge] post-completion notification failed for payment ${payment.id}:`, error);
    }
  });

  // Discord REST가 레이트리밋 대기로 길어져도 이후 매칭 큐가 멈추지 않게,
  // 알림 큐의 실패는 이 큐 안에서 소비합니다.
  autoChargeNotificationQueue = task.catch(() => undefined);
  return task;
}

// 서로 다른 Pushbullet 이벤트의 DB 매칭·잔액 반영만 한 건씩 처리한다.
// Discord 알림은 별도 큐로 보내므로 레이트리밋 대기가 이 큐를 막지 않는다.
export function enqueueAutoCharge(data, deps = {}) {
  const task = autoChargeQueue.then(() => processPayment(data, deps));
  autoChargeQueue = task.catch(() => undefined);
  return task;
}

export async function processPayment(data, deps = {}) {
  const prisma = deps.prisma;
  const client = deps.client;

  if (!prisma) {
    throw new Error('processPayment requires a prisma instance');
  }

  const content = String(data?.content ?? data?.text ?? '');
  const amount = extractDepositAmount(content);

  if (Number.isFinite(data?.receivedAt)) {
    console.log(`[auto-charge] processing notification after ${Date.now() - data.receivedAt}ms`);
  }

  if (amount === null) {
    console.log('[auto-charge] no amount found in webhook payload');
    return null;
  }

  const minDepositSetting = await prisma.systemSetting.findUnique({
    where: { key: 'MIN_DEPOSIT' },
  });

  const parsedMinAmount = Number.parseInt(minDepositSetting?.value ?? '', 10);
  const minAmount = Number.isNaN(parsedMinAmount) ? 1000 : parsedMinAmount;

  if (amount < minAmount) {
    console.log(
      `[auto-charge] amount below minimum: ${formatAmount(amount)}원 < ${formatAmount(minAmount)}원`
    );
    return null;
  }

  const cutoff = getAutoChargeWindowCutoff();

  try {
    const expiredCount = await expireStalePendingPayments(prisma, amount, cutoff);
    if (expiredCount > 0) {
      console.log(`[auto-charge] expired ${expiredCount} stale request(s) for amount ${formatAmount(amount)}원`);
    }
  } catch (error) {
    console.error('[auto-charge] failed to expire stale requests:', error);
  }

  const pendingPayments = await prisma.payment.findMany({
    where: {
      type: 'AUTO',
      status: 'PENDING',
      amount,
      createdAt: { gte: cutoff },
    },
    orderBy: { createdAt: 'asc' },
  });

  if (pendingPayments.length === 0) {
    console.log(`[auto-charge] no eligible pending requests found for ${formatAmount(amount)}원`);
    return null;
  }

  let matchedByName = false;

  for (const candidate of pendingPayments) {
    if (!matchesSenderName(content, candidate.senderName)) {
      continue;
    }

    matchedByName = true;

    try {
      const completedPayment = await completeAutoCharge(prisma, candidate, cutoff);
      if (!completedPayment) {
        continue;
      }

      console.log(
        `[auto-charge] completed: ${completedPayment.senderName} (+${formatAmount(completedPayment.points)}P)`
      );

      // 잔액 반영은 이미 트랜잭션으로 완료되었습니다. Discord API 요청은
      // 별도 직렬 큐에서 처리해 429 대기가 다음 입금 매칭을 막지 않게 합니다.
      void enqueueAutoChargeNotification(completedPayment, { prisma, client });

      return completedPayment;
    } catch (error) {
      console.error(`[auto-charge] failed to complete payment ${candidate.id}:`, error);
    }
  }

  if (matchedByName) {
    console.log(
      `[auto-charge] sender name matched, but payment could not be claimed for ${formatAmount(amount)}원`
    );
  } else {
    console.log(
      `[auto-charge] no sender-name match among recent pending requests for ${formatAmount(amount)}원`
    );
    // 디버깅용: 어떤 등록된 입금자명들과 대조했는지, 실제 원문이 무엇인지 남긴다.
    // 마스킹 패턴이 안 맞는 케이스(2글자 이름 등)를 눈으로 확인하기 위함.
    console.log(
      `[auto-charge][debug] raw content: ${JSON.stringify(content)}`
    );
    console.log(
      `[auto-charge][debug] candidate senderNames: ${JSON.stringify(pendingPayments.map(p => p.senderName))}`
    );
  }

  return null;
}
