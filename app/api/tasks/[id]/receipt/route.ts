import { NextResponse } from "next/server";
import { BACKEND_URL } from "@/lib/backend";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const cookie = request.headers.get("cookie");
  try {
    const upstream = await fetch(
      `${BACKEND_URL}/tasks/${encodeURIComponent(id)}/receipt`,
      {
        cache: "no-store",
        headers: cookie ? { Cookie: cookie } : undefined,
      }
    );
    return NextResponse.json(await upstream.json(), { status: upstream.status });
  } catch {
    return NextResponse.json(
      { error: "The AgentMesh backend is unavailable." },
      { status: 503 }
    );
  }
}
