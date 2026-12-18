import { archiveFile } from '~/archive'
import { createEnvironment } from '~/env'
import { installChatGPT } from '~/installChatGPT'
import { installGemini } from '~/installGemini'
import { installHost } from '~/installHost'
import { restore } from '~/snapshot'
import { start } from '~/start'

const [command, ...args] = Bun.argv.slice(2)

if (command === undefined) {
  await start()
} else if (command === 'install-host') {
  process.exit(await installHost(args))
} else if (command === 'install-gemini') {
  process.exit(await installGemini(args))
} else if (command === 'install-chatgpt') {
  process.exit(await installChatGPT(args))
} else if (command === 'restore' && args.length === 1 && args[0]) {
  const { DATA_DIR } = createEnvironment(process.env)
  await restore(args[0], archiveFile(DATA_DIR))
} else {
  console.error(
    'Usage: threadslop [install-host <user@host> | install-gemini | install-chatgpt | restore <snapshot>]',
  )
  process.exit(1)
}
