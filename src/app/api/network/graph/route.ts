import { NextResponse } from "next/server";
import { requireNetworkSession } from "@/lib/apiAuth";
import { getGraph } from "@/lib/network";
import { networkError } from "@/lib/networkSchemas";

export async function GET() {
  try {
    await requireNetworkSession();
    return NextResponse.json(await getGraph());
  } catch (e) {
    return networkError(e);
  }
}
