// @ts-check

// Bound the list carried in a URL independently of the actual Matroska
// TrackNumber. A file with three tracks can have e.g. 1, 257 and 65540.
export const maxSelection = 255;

/** @param {unknown} value @returns {value is number} */
export function trackNumber(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0xffffffff;
}

/** @param {unknown} selection @returns {number[]} */
export function checkedTracks(selection) {
  if (!Array.isArray(selection) || !selection.length || selection.length > maxSelection) throw Error('Invalid Matroska track selection.');
  const tracks = new Set();
  for (const number of selection) {
    if (!trackNumber(number)) throw Error('Invalid Matroska track number.');
    tracks.add(number);
  }
  return [...tracks];
}
