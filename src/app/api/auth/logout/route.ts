import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { deleteSession } from "@/lib/store";
import { SESSION_COOKIE, hashSessionToken } from "@/lib/auth";

export async function POST() {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) {
    const tokenHash = hashSessionToken(token);
    await deleteSession(tokenHash);
  }
  jar.delete(SESSION_COOKIE);
  return NextResponse.json({ ok: true });
}
