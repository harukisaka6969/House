import { NextResponse } from "next/server";
import { requireNetworkSession } from "@/lib/apiAuth";
import { saveMeeting } from "@/lib/network";
import { meetingSchema, networkError } from "@/lib/networkSchemas";

export async function POST(req: Request) {
  try {
    await requireNetworkSession();
    const input = meetingSchema.parse(await req.json());
    return NextResponse.json({ id: await saveMeeting(null, input) });
  } catch (e) {
    return networkError(e);
  }
}
