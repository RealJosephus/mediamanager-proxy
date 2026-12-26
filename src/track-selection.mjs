// @ts-check

// Bound the list carried in a URL independently of the actual Matroska
// TrackNumber. A file with three tracks can have e.g. 1, 257 and 65540.
export const maxSelection = 255;

/** @param {unknown} value @returns {value is number} */
export function trackNumber(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0xffffffff;
}

/** @param {Iterable<unknown>} selection @returns {Set<number>} */
export function checkedTrackSet(selection) {
  const tracks = new Set();
  let count = 0;
  for (const number of selection) {
    if (++count > maxSelection) throw Error('Invalid Matroska track selection.');
    if (!trackNumber(number)) throw Error('Invalid Matroska track number.');
    tracks.add(number);
  }
  if (!count) throw Error('Matroska keepTracks must include at least one track.');
  return tracks;
}

/** @param {unknown} selection @returns {number[]} */
export function checkedTracks(selection) {
  if (!Array.isArray(selection)) throw Error('Invalid Matroska track selection.');
  return [...checkedTrackSet(selection)];
}
