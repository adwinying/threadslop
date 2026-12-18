import type { Archive } from '~/archive'
import type { ChatGPTCollaborators } from '~/chatgpt'
import type { ListedChat } from '~/web'
import { chatgptLabel, connectChatGPT } from '~/chatgpt'
import { syncWebApp, toArchivedThread } from '~/webSync'

type ChatGPT = Awaited<ReturnType<typeof connectChatGPT>>
type ListedDot = Awaited<ReturnType<ChatGPT['listDots']>>[number]

/** The pages of the active or the archived chats, newest first. */
async function* listPages(chatgpt: ChatGPT, archived: boolean) {
  let offset: number | undefined = 0
  while (offset !== undefined) {
    const page = await chatgpt.listChats({ offset, archived })
    yield page.chats
    offset = page.nextOffset
  }
}

/** The Dots, as one page. */
async function* dotPages(chatgpt: ChatGPT) {
  yield await chatgpt.listDots()
}

/**
 * Archives the ChatGPT Threads whose last update changed, active and archived
 * chats and each Dot, as `syncWebApp` does.
 */
export const syncChatGPT = async (
  archive: Archive,
  collaborators: ChatGPTCollaborators,
) => {
  const chatgpt = await connectChatGPT(collaborators)
  await syncWebApp<ListedChat | ListedDot>({
    archive,
    label: chatgptLabel,
    lists: [
      listPages(chatgpt, false),
      listPages(chatgpt, true),
      dotPages(chatgpt),
    ],
    read: async (listed) => {
      if ('roomId' in listed) {
        const drafts = await chatgpt.readDot(listed.roomId)
        return toArchivedThread(listed, listed.createdAt, drafts)
      }
      const { createdAt, drafts } = await chatgpt.readChat(listed.threadId)
      return toArchivedThread(listed, createdAt, drafts)
    },
  })
}
