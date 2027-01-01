import type { AnyRouteDef } from "../route"
import { speechRoute, transcriptionRoute } from "./voice"
import { collectionRoutes } from "./collections"
import { commentRoutes } from "./comments"
import { dashboardRoutes } from "./dashboards"
import { getAssetRoute, getItemCropRoute } from "./assets"
import { askEvents, createAsk, deleteAsk, getAsk, listAsks } from "./asks"
import { getChatCapabilitiesRoute } from "./chat"
import { conversationRoutes } from "./conversations"
import {
  deleteDocumentRoute,
  getDocumentRoute,
  getDocumentVersionPdfRoute,
  listDocumentsRoute,
  listDocumentVersionsRoute,
  patchDocumentRoute,
  restoreDocumentRoute,
} from "./documents"
import { approveDocumentVersionRoute } from "./documents-approve"
import { getDocumentVersionPageRoute } from "./document-pages"
import { createExportRoute, downloadExportRoute, getExportRoute } from "./exports"
import { getItemRoute, listItemsRoute } from "./items-browse"
import {
  exportItemDirectRoute,
  getItemCitationRoute,
  getItemDataRoute,
  getItemPlotlyRoute,
} from "./items-data"
import { getItemSourceRoute } from "./items-source"
import { cancelJobRoute, getJobRoute, jobEventsRoute, listJobsRoute } from "./jobs"
import { getLibraryRoute } from "./library"
import { meRoute } from "./me"
import { createOpenApiRoute } from "./openapi"
import { getSearchRoute, postSearchRoute, suggestSearchRoute } from "./search"
import {
  createSourceRoute,
  deleteSourceRoute,
  listSourcesRoute,
  syncSourceRoute,
  updateSourceRoute,
} from "./sources"
import {
  completeUploadRoute,
  createUploadRoute,
  getUploadRoute,
  uploadContentRoute,
} from "./uploads"
import { getUsageLimitsRoute, getUsageRoute, putUsageLimitsRoute } from "./usage"
import {
  cancelDocumentVersionRoute,
  reapproveDocumentVersionRoute,
  retryDocumentVersionRoute,
} from "./versions"

const openApiRoute: AnyRouteDef = createOpenApiRoute(() => V1_ROUTES)

export const V1_ROUTES: readonly AnyRouteDef[] = [
  meRoute,
  listJobsRoute,
  getJobRoute,
  cancelJobRoute,
  jobEventsRoute,
  openApiRoute,
  createUploadRoute,
  uploadContentRoute,
  completeUploadRoute,
  getUploadRoute,
  listSourcesRoute,
  createSourceRoute,
  updateSourceRoute,
  deleteSourceRoute,
  syncSourceRoute,
  approveDocumentVersionRoute,
  retryDocumentVersionRoute,
  cancelDocumentVersionRoute,
  reapproveDocumentVersionRoute,
  getSearchRoute,
  postSearchRoute,
  suggestSearchRoute,
  listItemsRoute,
  getItemRoute,
  getItemDataRoute,
  getItemPlotlyRoute,
  getItemCitationRoute,
  exportItemDirectRoute,
  getItemSourceRoute,
  getItemCropRoute,
  getAssetRoute,
  createExportRoute,
  getExportRoute,
  downloadExportRoute,
  listDocumentsRoute,
  getDocumentRoute,
  listDocumentVersionsRoute,
  getDocumentVersionPdfRoute,
  getDocumentVersionPageRoute,
  patchDocumentRoute,
  deleteDocumentRoute,
  restoreDocumentRoute,
  getLibraryRoute,
  getUsageRoute,
  getUsageLimitsRoute,
  putUsageLimitsRoute,
  createAsk, getAsk, listAsks, deleteAsk, askEvents,
  getChatCapabilitiesRoute,
  ...conversationRoutes,
  ...collectionRoutes,
  ...commentRoutes,
  transcriptionRoute, speechRoute,
  ...dashboardRoutes,
]
