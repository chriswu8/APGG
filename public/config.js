/* Runtime config, loaded before app.js.

   APGG_API_BASE controls where the front-end sends API requests:
   - "" (empty)  => same-origin. Correct for normal browser use and for playing
                    over the LAN/Tailscale at http://<PC-IP>:3100 — requests are relative.
   - "http://<PC-IP>:3100" => used ONLY inside the packaged Android app, whose pages
                    load from a bundled localhost origin and so need an absolute URL.
                    The mobile build step (prepare-www.js) overwrites this value. */
window.APGG_API_BASE = '';
