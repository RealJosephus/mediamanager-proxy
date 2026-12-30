# MediaManager streaming proxy

The Node, Bun, Deno and Worker entry points serve short-lived HMAC-signed media URLs. A raw HTTP Range uses the original file coordinates. On a signed Cluster window the proxy removes unselected Matroska blocks as it reads the origin response.

## Run a self-hosted listener

Extract the runtime archive, configure the environment below and run one of these commands from its package directory. The listeners default to port 8787 on all interfaces. Set `HOST` and `PORT` to change the binding. Use a TLS reverse proxy for public traffic. Reload the service after changing operator approvals or keys.

| Runtime | Command |
| --- | --- |
| Node.js | `node src/node-server.mjs` |
| Bun | `bun run --bun src/node-server.mjs` |
| Deno | `deno run --no-prompt --allow-net --allow-env=HOST,PORT,PROXY_SIGNING_SECRET,PROXY_SEALING_SECRET,CLIENT_PROXY_PUBLIC_URL,CLIENT_PROXY_PROFILES,ALLOWED_ORIGINS,ALLOW_PRIVATE_UPSTREAM src/deno-server.mjs` |

Node and Bun share the HTTP adapter to preserve `Content-Length` on streamed ranges. [Bun's `--bun` flag](https://bun.com/docs/runtime#bun) runs the script using Bun even with a Node shebang. The [Deno listener](https://docs.deno.com/api/deno/http-server/) forwards the incoming Request and streams the returned Response directly. For fixed origins, limit Deno network access to the listener and all approved upstream addresses. The runtime package contains no third-party JavaScript dependencies. Linux CI installs pinned runtime binaries separately and exercises the packaged entry points against an HTTP media origin.

## Choose where MediaManager Server filters MKV tracks

Filtering starts disabled. In the MediaManager source, open **Administration → Storage → MKV track filtering proxy**. Select **Built-in server proxy** and save to run the bundled filter in the server process. This option needs no separate listener, profile, signing key or additional port.

To run the filter on another machine, deploy the listener above and configure a matching storage proxy profile on MediaManager Server.

1. Set a random `PROXY_SIGNING_SECRET` on the listener. If you also set `PROXY_SEALING_SECRET`, use the same pair of keys in the server profile. Keep the keys on those two services.
2. Register the proxy base URL, for example `https://edge.example.net/movies/`. Route `/movies/stream` and `/movies/health` to the listener. Preserve the request method, query, Range and If-Range. Allow the Web player origin for direct browser access.
3. If media lives on the server's disk, the proxy needs a route back to the server. MediaManager Server uses its published API URL or the matching subnet override when configured. Otherwise, a proxy on a directly connected LAN can use the matching server interface and listener port automatically. For a routed network, configure a reachable server URL including any mount path. Prefer a subnet override when the proxy uses a different address from other clients. The proxy uses a one-use grant to read each authorized range. For a trusted private network, see the private upstream setting below.
4. Choose **External proxy** with that profile and save. Check the selected profile to verify that the listener accepts scoped MKV tickets. A successful ordinary delivery check alone cannot establish that capability.

Compatible signed-in players receive the choice when they connect or when it changes. They apply it when preparing eligible multi-audio MKV originals. Selecting **Disabled** blocks subsequent window requests. The storage delivery profile and the server's outbound proxy remain independent.

For sources that bind download URLs to an IP address, choose the built-in filter. Original ranges and filtered windows then use the server's storage adapters and the server's current system, manual or direct outbound settings. Ensure the link issuer and the media host use the same exit when setting proxy exclusions. A separate proxy that reads a storage link directly has its own outbound IP.

MediaManager administrators can check a delivery profile before activating it. Route `GET /health` on the same base path as `GET /stream`. Without a ticket this endpoint reports runtime availability. A signed check carries a sealed, random identifier under `https://check.mediamanager.invalid/` and returns that identifier in `X-Stream-Check` on a 204 response. Both services must agree on their signing and sealing keys. Checks never fetch an upstream, and the health endpoint rejects media tickets.

## Enable a Jellyfin or Emby profile

The media-server operator mounts the ticket issuer at the media API origin. The player can then fetch the sealed ticket from that origin and use a separate host for media delivery. Both routes run the same proxy configuration.

Use HTTPS directory URLs for profile mounts. HTTP is also accepted on loopback. Leave out credentials, queries and fragments, including empty `?` and `#` suffixes. Encode reserved characters in directory names as path data, such as `%3F` and `%23`. The SDK's `proxyBaseUrl` also expects a directory URL. The upstream media URL can still carry signed query parameters.

1. Set a random server-side `PROXY_SIGNING_SECRET` and `PROXY_SEALING_SECRET` on the issuer and stream service. For example, generate each value with `openssl rand -hex 32`.
2. Set `CLIENT_PROXY_PUBLIC_URL` to the public stream base, for example `https://edge.example.net/movies/`. Route `/movies/stream` to this proxy, preserving the public Host, path and query.
3. Set `ALLOWED_ORIGINS` to the exact Web player origin, for example `https://watch.example.net`. Separate additional trusted player origins with commas. Profile issuance requires an explicit matching origin.
4. Set `CLIENT_PROXY_PROFILES` to a JSON array of operator approvals. Each `source` is the canonical media **API root**, including any reverse-proxy prefix and Emby's `/emby/`. Use the source account ID returned for the signed-in user and a fresh revision for each approval. Set `"kind": "emby"` for Emby accounts. Existing Jellyfin entries can omit `kind`.

   ```json
   [
     { "source": "https://library.example.net/jellyfin/", "userId": "0123456789abcdef0123456789abcdef", "revision": "approval-2026-01" },
     { "source": "https://emby.example.net/emby/", "userId": "abcdef0123456789abcdef0123456789", "revision": "approval-2026-02", "kind": "emby" }
   ]
   ```

5. At that source origin route exactly `<api-root>/mediamanager-proxy/tickets` to the issuer, preserving Host and path. Keep the ordinary source API and media routes pointed at the media server. For the example above, an nginx location on `library.example.net` would be

   ```nginx
   location = /jellyfin/mediamanager-proxy/tickets {
       proxy_set_header Host $http_host;
       proxy_pass http://profile_proxy;
   }
   ```

   Scope access logs on the stream route to the path so they omit bearer ticket queries. The issuer, stream service and media API should be excluded from shared response caching.
6. In the client connection form select **Use an operator-approved MKV proxy for Web playback on this account** and enter the stream base from step 2. For an existing slot, open **Sources → Web MKV proxy** under that account. **Turn off proxy** withdraws consent for subsequent reads. A new connection starts with the switch off.

Apply the media API's ingress restrictions to the issuer location. The issuer accepts the account's existing session token on the source-origin POST. Jellyfin identifies the account through `Users/Me`. Emby identifies it through an issuer-owned device session, then supplies its policy through `Users/{Id}`. The issuer checks playback permission, remote access policy, and direct playback of the selected edition using the player's actual codec profile. It constructs the static media route itself. The stream service checks the signed ticket, current profile approval and browser origin on every request, then uses the sealed source token on the approved media route. Authenticated requests and window fetches reject redirects.

The [HTTP mount test](tests/profile-mount.mjs) exercises both API roots and a separate delivery path on the packaged Node, Deno and Bun listeners. It checks preflight, issuance, sparse Cluster delivery and a revoked login against a local protocol fixture.

Tickets last five minutes. During playback the player can renew the current stream through its owning slot. To revoke an operator approval, remove its row on **every serving instance** and reload the configuration. Use a new revision if the same profile is later approved again. Removing or rotating the row rejects already issued tickets on their next read. Revoking the source login also revokes access at the media API. An in-flight bounded read can finish.

Private upstream access is disabled by default. Set `ALLOW_PRIVATE_UPSTREAM=true` only for trusted self-hosted networks. When an embedded listener reloads this setting, the next account check, playback check, media read or storage redirect uses the current policy.

The issuer accepts up to 8 KiB of selection data. Include the selected `audioStreamIndex` and every embedded audio stream index in ascending order in `audioStreamIndices`. The issuer checks a unique edition and returns the verified list with each ticket. A changed or ambiguous list invalidates the mapping from stream indices to Matroska track numbers. External audio files do not contribute to the ordering.

An edition can advertise a list of formats such as Jellyfin's `mkv,webm` or FFprobe's `matroska,webm`. Both the edition and decoder profile must include `mkv` or `matroska`. The issuer checks the selected embedded audio and the first embedded video against the profile when the source reports their codecs. Cover art does not count as a video track.

Reading the selection and checking the session, account and playback permission share a ten-second deadline, with an 8 MiB limit on each decoded JSON response. A player disconnect releases outstanding reads. A change to the approved profile, player origin or stream address during those checks prevents issuance. If authorization fails, the player retains its direct media path.

The issuer requests a fresh, complete document for every check, including renewals. It rejects partial responses even if their payload parses as valid JSON. Placeholders, growing inputs and sources that require opening or closing stay with the media server. A completed recording becomes eligible when the server offers a finite DirectPlay edition without a live session.

## Updating the container runtime

The [source lock](tools/third-party/node.json) binds the Alpine image digest to a Node commit and its bundled license. Use the full Node release commit and a digest-pinned image of the form `node:VERSION-alpine@sha256:DIGEST`. The preview checks the upstream version header and prints the license digest. Review the corresponding upstream license before updating.

```sh
node tools/node-source.mjs preview COMMIT IMAGE
node tools/node-source.mjs update COMMIT IMAGE LICENSE_SHA256
node tools/node-source.mjs check
```

Commit the Dockerfile, lock and license together. CI compares the license byte for byte with the upstream release. Packaging checks the actual runtime version inside the image using the local files, so building the image requires no license download.

## Playback capability

The proxy allows ten seconds for media response headers across all redirects. A timeout before headers returns HTTP 504. After headers, each pending read has fifteen seconds to produce data or reach the end of the stream. A stalled read cancels the origin and fails the stream so the player can resume from the last delivered offset. Pauses between reads have no time limit.

Each redirect ends the previous origin request before starting the next one. Cancelling a response body, rejecting an invalid range or failing a media read aborts the underlying fetch even if the player keeps its connection open. Cleanup of one request never blocks the next seek.

Use one `ticket` per URL. The proxy requests uncached media on every hop and sends only ticket-supplied storage credentials. After a redirect leaves the storage origin, only the range, its validator and identity encoding continue along the chain, even if a later hop returns to that origin. Success and error responses both prohibit caching so accounts can safely share a storage path.

Raw responses preserve a valid HTTP `Date` from the final source. This lets a client compare `Last-Modified` with the source clock before deciding whether a date is suitable for resuming a file. Transformed responses have their own generation time.

Raw reads, Cluster windows and confirmed end-of-file responses carry `X-Stream-Storage-Origin`. Its 43 unpadded base64url characters identify the final storage origin under the relay's signing key. Different signed URLs on the same origin keep the same identifier. The relay generates it after following redirects and ignores any value sent by storage. A player without a usable file validator can continue reading from the same route, but must stop combining ranges if the identifier changes, appears or disappears. Older relays omit it. The identifier cannot authorize a download resume or replace an ETag or Last-Modified date.

For a single open-ended resume, storage can cap each response before EOF when the start matches, the total size is known and the source confirms the supplied If-Range validator. Continue at the byte after the returned interval with the same validator. Closed ranges, suffixes and Cluster windows retain their original bounds.

A raw request for multiple byte ranges can return a multipart response or a single contiguous span. For a single span, the proxy uses the original file length to resolve suffixes and clip ranges at EOF. The span must cover every requested byte still available and contain no gaps between the ranges. When all ranges start beyond EOF, the proxy preserves the verified file length on HTTP 416 and discards the origin's error page. Profile tickets still require one bounded range per read.

For multipart reads the proxy verifies each part's original byte coordinates, length and available version headers. Parts can arrive out of order or cover adjacent requests together. When requests overlap, only the overlapping bytes can appear more than once, up to the number of times requested. The proxy streams each payload directly and holds the closing delimiter until the parts cover all requested bytes and the origin finishes cleanly. The MIME framing before each payload and the closing section each have a 16 KiB limit. Discard incomplete responses.

Web and PWA decoder playback can strip unselected **embedded audio** from finite, indexed, multi-audio Matroska DirectPlay streams. Video, subtitle and other tracks remain available. Track changes acquire a fresh selection at the current playback position. Ordinary metadata reads use raw byte ranges. Only complete supported Clusters are compacted. The decoder reconstructs source byte offsets locally for seeking.

Use the strong ETag from the first range as the If-Range validator. On origins with only a Last-Modified date, send the exact HTTP date. Each Cluster response carries the original file length in X-Stream-Window-Range and the available source validators in X-Stream-Source-ETag and X-Stream-Source-Last-Modified. Check those values before using any transformed bytes.

Use the file's actual Matroska TrackNumber values in ticket defaults, the keepTracks query parameter or X-Stream-Strip-Tracks. Each selection accepts up to 255 positive unsigned 32-bit numbers. Sparse numbering, including values above 255, keeps its original order. Source stream indices and display order are independent of these numbers.

MediaManager Server can limit a ticket to original bytes with `mediaScope: 'raw'`, or to a single Cluster with `mediaScope: { start, end, method, layout }` and `keepTracks`. The latter uses inclusive offsets, `GET` or `HEAD`, and an optional `'sparse'` layout. `buildSignedProxyUrl` appends the signed coordinates and layout. Request the returned URL unchanged. Switching tracks requires a new ticket. Server windows use version 2 so older proxies reject them safely. Upgrade the proxy before enabling external filtering. Ordinary range tickets retain version 1 for compatibility.

For sources without a storage link, the external proxy reads a single range from the server's published URL. The server seals a short-lived access header into the ticket and sets `noRedirect: true` in the window scope. The proxy must be able to reach that address directly. The private network policy also applies to this address.

The streaming and buffer APIs apply the same limits to each input iterable before deduplication. A block outside the supported number range fails the strip operation even when it would be removed. Discard partial output and use the original bytes for that range.

An upstream server must send the original file bytes. A raw relay can report `X-Stream-Stripped-Bytes: 0`. A decimal zero with leading zeros is normalized to `0`. The proxy rejects repeated counts, track selection, window coordinates or other evidence of prior filtering. The browser can read the exposed encoding and version headers to verify the response. Full-file filtering checks both the HTTP byte count and each finite Segment boundary when declared. A chunked transfer ending between Clusters can still be incomplete. The sequential output omits stale Segment checksums, SeekHeads and Cues. Read the original index via raw ranges for seeking.

Every closed `window` covers one complete Cluster with a timestamp and an explicit track selection. The minimum length is seven bytes, including the four-byte Cluster ID, a size field and the Timestamp element. Compact windows must leave room for a finite source size. Both layouts check element sizes and BlockGroup boundaries as bytes arrive, including the children of removed groups. A second Cluster, partial child, duplicate Block or more than 64 KiB of metadata before a group's Block fails the stream. Discard incomplete responses and read the original range.

Each indexed response admits up to 131,072 Cluster children, counting the children of retained BlockGroups and up to 16,384 sparse offset records. Adjacent omissions form a single record. The producer and relay enforce the same limits as the decoder. If either limit is exceeded, discard the window and request the original range.

For in-memory reads, call `stripMatroskaClusterBuffer(bytes, tracks, { preserveOffsets: false })` for one compact window or pass `true` for one sparse window. Each retains the timestamp even if all blocks belong to other tracks. Omit the options for a sequential file, where empty Clusters are suppressed.

For relative cue positions or an unknown-size Cluster, request `layout=sparse`. For an unknown size, end the range immediately before the next indexed Segment element or at the end of the Segment.

The proxy responds with `X-Stream-Window-Layout: sparse`. Each top-level Void inside that Cluster has a four-byte unsigned big-endian payload giving the total original length of the omitted run, including its headers. Original top-level Voids and obsolete CRC and position elements participate in those runs. A reader restores the source Cluster header and expands the runs into virtual EBML Voids before seeking. Other elements, including nested Voids inside retained BlockGroups, keep their exact bytes. Reject any gap map that fails to cover the source Cluster exactly.

Each gap occupies six bytes on the wire and replaces at least two source bytes. Small Voids can therefore make a sparse response larger than the original window. A relay can check these responses incrementally with `MatroskaClusterStripper.verifyWindow({ keepTracks, windowLength, preserveOffsets })`. Pass each encoded chunk to `push` before forwarding it, then call `finish()` at EOF. The relay checks the selected tracks, frame lacing, element boundaries and whether the restored extent fits a possible source header. The decoder uses its original header and cues to check the exact offsets and timestamps.

The SDK carries the original source URL separately from the signed window descriptor. Native libmpv, TV, HLS, transcodes, live streams and unsupported files use their negotiated delivery route. Missing consent or an older saved boolean without a matching endpoint produces no ticket request. Unavailable authorization, an unusable index or a failed window read falls back to the original authorized stream. The Web statistics panel reports the observed route, media bytes received, savings and fallback reason.
