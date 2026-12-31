import { useToast } from "../primitives/Toast"
import { buttonClass, type Item } from "./api"
import { copyImage } from "./copy"

export function CopyImageButton({ item }: { item: Item }) {
  const toast = useToast()
  return <button type="button" className={buttonClass} onClick={() => void copyImage(item, toast.show)}>Copy image + citation</button>
}
