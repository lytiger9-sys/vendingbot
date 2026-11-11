import {
  ContainerBuilder,
  Events,
  MessageFlags,
  Routes,
  SeparatorBuilder,
  TextDisplayBuilder,
} from 'discord.js';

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

      // Discord의 글로벌 bulk overwrite는 기존 명령어를 현재 목록으로
      // 통째로 교체한다. 별도로 fetch/delete할 필요가 없고, 빈 배열이면
      // 기존 글로벌 명령어도 모두 제거된다.
      await client.rest.put(
        Routes.applicationCommands(process.env.CLIENT_ID),
        { body: commandData },
      );

      console.log(`Reset and registered ${commandData.length} global slash commands to Discord.`);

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
