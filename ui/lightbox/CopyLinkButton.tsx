import { useToast } from "../primitives/Toast"
import { buttonClass } from "./api"
import { copyLink } from "./copy"

export function CopyLinkButton() {
  const toast = useToast()
  return <button type="button" className={buttonClass} onClick={() => void copyLink(toast.show)}>Copy link</button>
}
