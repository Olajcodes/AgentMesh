import { NextResponse } from "next/server";
import { BACKEND_URL } from "@/lib/backend";

async function proxyTasks(request: Request, init: RequestInit) {
  const headers = new Headers(init.headers);
  const cookie = request.headers.get("cookie");
  if (cookie) headers.set("Cookie", cookie);

  let upstream: Response;
  try {
    upstream = await fetch(`${BACKEND_URL}/tasks`, { ...init, headers });
  } catch {
    console.error("[tasks] Could not reach backend");
    return NextResponse.json(
      { error: "The AgentMesh backend is unavailable. For local development, run pnpm server:dev." },
      { status: 503 }
    );
  }

  const renderRouting = upstream.headers.get("x-render-routing");
  if (upstream.status === 503 && renderRouting === "suspend") {
    return NextResponse.json(
      { error: "The AgentMesh backend is suspended on Render." },
      { status: 503 }
    );
  }
  if (upstream.status === 404 && renderRouting === "no-server") {
    return NextResponse.json(
      { error: "Render has no service at the configured AgentMesh backend URL." },
      { status: 502 }
    );
  }

  try {
    const data = await upstream.json();
    const response = NextResponse.json(data, { status: upstream.status });
    const setCookie = upstream.headers.get("set-cookie");
    if (setCookie) response.headers.set("set-cookie", setCookie);
    return response;
  } catch {
    console.error("[tasks] Invalid response from backend", {
      status: upstream.status,
      contentType: upstream.headers.get("content-type"),
    });
    if (upstream.status === 503) {
      return NextResponse.json(
        { error: "The AgentMesh backend is temporarily unavailable." },
        { status: 503 }
      );
    }
    return NextResponse.json(
      { error: "The AgentMesh backend returned an invalid response." },
      { status: 502 }
    );
  }
}

export async function GET(request: Request) {
  return proxyTasks(request, { cache: "no-store" });
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  return proxyTasks(request, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
