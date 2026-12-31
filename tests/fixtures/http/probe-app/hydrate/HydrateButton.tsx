"use client"

import { useState } from "react"

export function HydrateButton() {
  const [clicks, setClicks] = useState(0)
  return (
    <div>
      <button type="button" onClick={() => setClicks((c) => c + 1)}>
        Hydrate counter
      </button>
      <p>Clicks: {clicks}</p>
    </div>
  )
}
