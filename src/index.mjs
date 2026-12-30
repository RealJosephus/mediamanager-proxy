// @ts-check

export {
  MatroskaClusterStripper,
  concatUint8Arrays,
  createMatroskaStripStream,
  stripMatroskaBody,
  stripMatroskaClusterBuffer,
  vintWidth,
} from './ebml-strip.mjs';

export {
  buildSignedProxyUrl,
  fromBase64Url,
  sealUpstreamHeaders,
  signProxyTicket,
  toBase64Url,
  unsealUpstreamHeaders,
  verifyProxyTicket,
} from './crypto-ticket.mjs';

export {
  createProxyFetchHandler,
  isPrivateOrLoopbackHost,
  parseKeepTracksParam,
} from './proxy-handler.mjs';

export {
  confirmsEndOfMedia,
  discardResponse,
  exactMediaBody,
  fetchForRequest,
  hasMediaTransform,
  isAmbiguousMediaType,
  isMediaErrorDocument,
  matchesMediaValidator,
  mediaModificationDate,
  mediaRangeLength,
  mediaResponseBody,
} from './media-range.mjs';
