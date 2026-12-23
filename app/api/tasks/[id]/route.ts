import { NextResponse } from "next/server";
import { BACKEND_URL } from "@/lib/backend";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const cookie = request.headers.get("cookie");
  let res: Response;
  try {
    res = await fetch(`${BACKEND_URL}/tasks/${encodeURIComponent(id)}`, {
      cache: "no-store",
      headers: cookie ? { Cookie: cookie } : undefined,
    });
  } catch {
    return NextResponse.json(
      { error: "The AgentMesh backend is unavailable." },
      { status: 503 }
    );
  }
  try {
    return NextResponse.json(await res.json(), { status: res.status });
  } catch {
    return NextResponse.json(
      { error: "The AgentMesh backend returned an invalid response." },
      { status: 502 }
    );
  }
}
