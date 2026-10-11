import {
  ContainerBuilder,
  Events,
  MessageFlags,
  Routes,
  SeparatorBuilder,
  TextDisplayBuilder,
} from 'discord.js';
import { createHash } from 'node:crypto';
import { prisma } from '../index.js';

const COMMANDS_HASH_SETTING = 'DISCORD_COMMANDS_HASH';

function getCommandHash(commandData) {
  const normalizedCommands = [...commandData]
    .sort((left, right) => left.name.localeCompare(right.name));

  return createHash('sha256')
    .update(JSON.stringify(normalizedCommands))
    .digest('hex');
}

export default {
  name: Events.ClientReady,
  once: true,
  async execute(client) {
    console.log(`Bot is ready as ${client.user.tag}`);
    console.log(`Serving ${client.guilds.cache.size} servers`);

    try {
      const commandData = client.slashCommands
        .map(cmd => cmd.data.toJSON())
        .sort((left, right) => left.name.localeCompare(right.name));

      if (commandData.length === 0) {
        console.log('No slash commands to register.');
        return;
      }

      const commandHash = getCommandHash(commandData);
      const previousCommandHash = await prisma.systemSetting.findUnique({
        where: { key: COMMANDS_HASH_SETTING },
      });

      if (previousCommandHash?.value === commandHash) {
        console.log(`Slash commands unchanged; skipped Discord registration (${commandData.length} command(s)).`);
      } else {
        await client.rest.put(
          Routes.applicationCommands(process.env.CLIENT_ID),
          { body: commandData }
        );

        await prisma.systemSetting.upsert({
          where: { key: COMMANDS_HASH_SETTING },
          update: { value: commandHash },
          create: { key: COMMANDS_HASH_SETTING, value: commandHash },
        });

        console.log(`Registered ${commandData.length} slash commands to Discord.`);
      }

      try {
        const devUserId = process.env.DEV_USER_ID;
        if (devUserId) {
          const devUser = await client.users.fetch(devUserId).catch(() => null);
          if (devUser) {
            const commandList = commandData
              .map(cmd => `**/${cmd.name}:** ${cmd.description || 'No description'}`)
              .join('\n');
            const container = new ContainerBuilder()
              .setAccentColor(0x00FF00)
              .addTextDisplayComponents(
                new TextDisplayBuilder().setContent('## Slash commands registered'),
              )
              .addSeparatorComponents(new SeparatorBuilder())
              .addTextDisplayComponents(
                new TextDisplayBuilder().setContent(
                  `Registered ${commandData.length} slash commands.\n\n${commandList}`,
                ),
              );

            await devUser.send({
              components: [container],
              flags: MessageFlags.IsComponentsV2,
            });
          }
        }
      } catch (devError) {
        console.error('Failed to notify dev user:', devError);
      }
    } catch (error) {
      console.error('Failed to register slash commands:', error);
    }
  }
};
