export const LIGHTBOX_STRINGS = {
  crop: "Original crop", page: "On page", redraw: "Redraw · approximate", details: "Details",
  gone: "This chart is no longer in the library.", loading: "Loading item…", unavailable: "This item could not be loaded.",
  newer: "A newer version of this report exists.", current: "Open the current chart",
  hollow: "Hollow points are estimated from the chart.", table: "View as table",
  noRedraw: "No redraw for this chart yet", no_helper_for_shape: "this chart type isn't supported yet",
  invalid_tool_input: "the extracted data didn't pass checks", no_chart_data: "no chart data is available",
  copied: "Copied image with citation: ", fallback: "Couldn't copy; downloaded the image instead.",
  link: "Copied link", linkFailed: "Couldn't copy the link.", similar: "More like this",
  in: "Zoom in", out: "Zoom out", reset: "Reset", download: "Download",
  pdf: (page: number) => "Open PDF at p. " + String(page),
} as const
