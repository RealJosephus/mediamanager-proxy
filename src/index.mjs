// @ts-check

export {
  MatroskaClusterStripper,
  concatUint8Arrays,
  createMatroskaStripStream,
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

export { exactMediaBody, mediaRangeLength } from './media-range.mjs';
