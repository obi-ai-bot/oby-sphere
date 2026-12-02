### Security: a third review

- **A request line that isn't a URL gets `400`, and the relay keeps running.** A request target the HTTP parser takes but no URL is (`/\[`, `//[`, a port past 65535) used to end a `node server.mjs` process before anything was checked, so anyone who could reach its port stopped the Sphere with one line, as often as it was restarted. Anything a request still throws now ends that request, never the process.
