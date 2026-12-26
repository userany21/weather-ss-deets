import { NextResponse } from "next/server";
import { adminGuard } from "@/lib/automation/auth";
import { getUpcoming } from "@/lib/automation/watchlist";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function GET(req: Request) {
  const blocked = await adminGuard(req);
  if (blocked) return blocked;
  try {
    return NextResponse.json(await getUpcoming());
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Could not load" }, { status: 500 });
  }
}
