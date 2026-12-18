import crypto from "crypto";
import { promisify } from "util";
import { cookies } from "next/headers";
import { mutate, nowISO, readConsistent } from "./store";
import type { Role, User, Workspace } from "./types";

export const SESSION_COOKIE = "melouz_session";
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30;

const scryptAsync = promisify(crypto.scrypt) as (
  password: string,
  salt: string,
  keylen: number
) => Promise<Buffer>;

export function hashSessionToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = (await scryptAsync(password, salt, 64)).toString("hex");
  return `${salt}:${hash}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const expected = Buffer.from(hash, "hex");
  if (expected.length !== 64) return false;
  const candidate = await scryptAsync(password, salt, 64);
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

export async function createSession(userId: string): Promise<string> {
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = hashSessionToken(token);
  await mutate((db) => {
    const now = Date.now();
    db.sessions = db.sessions.filter((s) => new Date(s.expires_at).getTime() > now);
    db.sessions.push({
      token_hash: tokenHash,
      user_id: userId,
      created_at: nowISO(),
      expires_at: new Date(now + SESSION_TTL_MS).toISOString(),
    });
  });
  return token;
}

export async function setSessionCookie(token: string): Promise<void> {
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_TTL_MS / 1000,
  });
}

export async function clearSessionCookie(): Promise<void> {
  const jar = await cookies();
  jar.delete(SESSION_COOKIE);
}

export async function getSessionUser(): Promise<User | null> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const tokenHash = hashSessionToken(token);
  return readConsistent(async (read) => {
    const [session] = await read("sessions", { _id: tokenHash });
    if (!session || new Date(session.expires_at).getTime() < Date.now()) return null;
    const [user] = await read("users", { _id: session.user_id });
    return user ?? null;
  });
}

export async function getUserWorkspaces(userId: string) {
  return readConsistent(async (read) => {
    const memberships = await read("workspace_members", { user_id: userId });
    const workspaceIds = [...new Set(memberships.map((m) => m.workspace_id))];
    if (workspaceIds.length === 0) return [];

    const [workspaces, projects, allMemberships] = await Promise.all([
      read("workspaces", { _id: { $in: workspaceIds } }),
      read("projects", { workspace_id: { $in: workspaceIds } }),
      read("workspace_members", { workspace_id: { $in: workspaceIds } }),
    ]);
    const workspaceById = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
    const projectCounts = new Map<string, number>();
    const memberCounts = new Map<string, number>();
    for (const project of projects) {
      projectCounts.set(project.workspace_id, (projectCounts.get(project.workspace_id) ?? 0) + 1);
    }
    for (const member of allMemberships) {
      memberCounts.set(member.workspace_id, (memberCounts.get(member.workspace_id) ?? 0) + 1);
    }

    return memberships.flatMap((membership) => {
      const workspace = workspaceById.get(membership.workspace_id);
      if (!workspace) return [];
      return [{
        id: workspace.id,
        name: workspace.name,
        slug: workspace.slug,
        description: workspace.description,
        role: membership.role,
        is_company: workspace.is_company,
        project_count: projectCounts.get(workspace.id) ?? 0,
        member_count: memberCounts.get(workspace.id) ?? 0,
        created_at: workspace.created_at,
      }];
    });
  });
}

export async function getMembership(
  workspaceId: string,
  userId: string
): Promise<{ role: Role; workspace: Workspace } | null> {
  return readConsistent(async (read) => {
    const [member] = await read("workspace_members", { workspace_id: workspaceId, user_id: userId });
    if (!member) return null;
    const [workspace] = await read("workspaces", { _id: workspaceId });
    if (!workspace) return null;
    return { role: member.role, workspace };
  });
}

export function isAdminRole(role: Role): role is "admin" | "owner" {
  return role === "admin" || role === "owner";
}

export function isLeadRole(role: Role): boolean {
  return role === "lead" || isAdminRole(role);
}

export function isSuperiorRole(role: Role | undefined | null): boolean {
  return role === "lead" || role === "admin" || role === "owner";
}

export async function findCompanyWorkspace() {
  return readConsistent(async (read) => {
    const [company] = await read("workspaces", { is_company: true });
    if (company) return company;
    const [workspace] = await read("workspaces");
    return workspace ?? null;
  });
}
