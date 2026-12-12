// The Worker behind the hosted site. Static files (the built web app) are
// served before it runs; it runs first only for /chain/*, the proxy, and
// otherwise only for a path with no file, which is a 404: the app uses hash
// routes, so it needs no single-page fallback.

import { proxy } from "./proxy.ts";

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/chain" || pathname.startsWith("/chain/")) {
      return proxy(request, { key: env.DEMETER_API_KEY, limiter: env.CHAIN_LIMITER });
    }
    return new Response("Not found.\n", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" },
    });
  },
} satisfies ExportedHandler<Env>;
