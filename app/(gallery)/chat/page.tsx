import { requirePage } from "../../_boundary/page-gate"
import { ChatPageClient } from "../../../ui/chat/ChatPageClient"

export const runtime = "nodejs"

export default async function ChatPage() {
  await requirePage()
  return <ChatPageClient />
}
