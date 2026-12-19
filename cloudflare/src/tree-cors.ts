/** CORS for the Prompt Tree web app, shared by the tree routes and the sign-in exchange (no Durable Object imports). */

/** CORS headers for the web app, or null when the request has no Origin or one that isn't allowed. */
export function treeCors(request: Request, allowed: string | undefined): Record<string, string> | null {
  const origin = request.headers.get("Origin");
  if (!origin) return null;
  const ok = (allowed ?? "").split(",").map(s => s.trim()).filter(Boolean).some(entry => {
    const wild = entry.match(/^(https?:\/\/)\*\.(.+)$/);
    if (!wild) return entry === origin;
    return origin.startsWith(wild[1]) && origin.slice(wild[1].length).endsWith(`.${wild[2]}`);
  });
  if (!ok) return null;
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Duration-Sec",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

/** The response with the CORS headers added (a new Response, since fetched ones can have immutable headers). */
export function withCors(response: Response, cors: Record<string, string> | null): Response {
  if (!cors) return response;
  const out = new Response(response.body, response);
  for (const [key, value] of Object.entries(cors)) out.headers.set(key, value);
  return out;
}
