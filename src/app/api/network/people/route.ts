import { NextResponse } from "next/server";
import { requireNetworkSession } from "@/lib/apiAuth";
import { createPerson } from "@/lib/network";
import { networkError, personSchema } from "@/lib/networkSchemas";

export async function POST(req: Request) {
  try {
    await requireNetworkSession();
    const input = personSchema.parse(await req.json());
    return NextResponse.json({ person: await createPerson(input) });
  } catch (e) {
    return networkError(e);
  }
}
