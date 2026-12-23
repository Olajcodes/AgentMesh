import { BACKEND_URL } from "@/lib/backend";

export async function GET(
  request: Request,
  context: { params: Promise<{ taskId: string }> }
) {
  const { taskId } = await context.params;
  let upstream: Response;
  try {
    const cookie = request.headers.get("cookie");
    upstream = await fetch(`${BACKEND_URL}/stream/${encodeURIComponent(taskId)}`, {
      headers: {
        Accept: "text/event-stream",
        ...(cookie ? { Cookie: cookie } : {}),
      },
      signal: request.signal,
    });
  } catch {
    return Response.json(
      { error: "The AgentMesh backend is unavailable." },
      { status: 503 }
    );
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "Content-Type": upstream.headers.get("content-type") ?? "text/event-stream",
      "Cache-Control": upstream.headers.get("cache-control") ?? "no-cache",
      ...(upstream.status < 400 ? { Connection: "keep-alive" } : {}),
    },
  });
}
