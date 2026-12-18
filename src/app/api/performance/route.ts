import { NextResponse } from "next/server";
import { readConsistent } from "@/lib/store";
import { handleApiError, requireMember, ApiError } from "@/lib/api";
import { isAdminRole } from "@/lib/auth";
import type { Role } from "@/lib/types";

interface MetricsRow {
  user: { id: string; name: string; email: string; avatar_color: string };
  role: Role;
  assigned: number;
  pending: number;
  submitted: number;
  approved: number;
  rejected: number;
  in_review: number;
  completion_rate: number;
  avg_approval_hours: number | null;
  assigned_work: number;
  created_issues: number;
  submit_count: number;
  resubmit_count: number;
  raised: { id: string; key: string; title: string; status: string; created_at: string }[];
  works: {
    id: string;
    issue_id: string;
    issue_key: string;
    issue_title: string;
    status: string;
    submit_count: number;
    resubmit_count: number;
    assigned_at: string;
    submitted_at: string | null;
    rejection_reason: string | null;
  }[];
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const workspaceId = url.searchParams.get("workspace");
    if (!workspaceId) throw new ApiError(400, "workspace query parameter is required");
    const { user: me, role: myRole } = await requireMember(workspaceId);

    const admin = isAdminRole(myRole);
    const lead = myRole === "lead";

    const data = await readConsistent(async (read) => {
      const [members, projects] = await Promise.all([
        read("workspace_members", { workspace_id: workspaceId }),
        read("projects", { workspace_id: workspaceId }),
      ]);
      const visibleMembers = members.filter((m) => {
        if (admin) return true;
        if (lead) return m.role === "employee" || m.user_id === me.id;
        return m.user_id === me.id;
      });
      const projectIds = projects.map((project) => project.id);
      const issues = projectIds.length
        ? await read("issues", { project_id: { $in: projectIds } })
        : [];
      const userIds = visibleMembers.map((member) => member.user_id);
      const issueIds = issues.map((issue) => issue.id);
      const [assignments, users] = await Promise.all([
        userIds.length && issueIds.length
          ? read("issue_assignments", {
              user_id: { $in: userIds },
              issue_id: { $in: issueIds },
            })
          : [],
        userIds.length ? read("users", { _id: { $in: userIds } }) : [],
      ]);
      return { projects, visibleMembers, issues, assignments, users };
    });
    const { projects, visibleMembers: visible, issues, assignments, users } = data;
    const projectById = new Map(projects.map((project) => [project.id, project]));
    const issueById = new Map(issues.map((issue) => [issue.id, issue]));
    const userById = new Map(users.map((user) => [user.id, user]));
    const assignmentsByUser = new Map<string, typeof assignments>();
    const issuesByReporter = new Map<string, typeof issues>();
    for (const assignment of assignments) {
      const rows = assignmentsByUser.get(assignment.user_id) ?? [];
      rows.push(assignment);
      assignmentsByUser.set(assignment.user_id, rows);
    }
    for (const issue of issues) {
      if (!issue.reporter_id) continue;
      const rows = issuesByReporter.get(issue.reporter_id) ?? [];
      rows.push(issue);
      issuesByReporter.set(issue.reporter_id, rows);
    }
    for (const rows of issuesByReporter.values()) {
      rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
    }

    const rows: MetricsRow[] = visible.map((m) => {
      const user = userById.get(m.user_id)!;
      const info = {
        id: user.id,
        name: user.name,
        email: user.email,
        avatar_color: user.avatar_color,
      };
      const memberAssignments = assignmentsByUser.get(m.user_id) ?? [];
      const approved = memberAssignments.filter((a) => a.status === "approved").length;
      const rejected = memberAssignments.filter((a) => a.status === "rejected").length;
      const submitted = memberAssignments.filter((a) => a.status === "submitted").length;
      const pending = memberAssignments.filter((a) => a.status === "pending").length;

      const approvalTimes = memberAssignments
        .filter((a) => a.approved_at && a.submitted_at)
        .map(
          (a) =>
            (new Date(a.approved_at as string).getTime() -
              new Date(a.submitted_at as string).getTime()) /
            3_600_000
        );
      const avgApproval =
        approvalTimes.length > 0
          ? approvalTimes.reduce((s, x) => s + x, 0) / approvalTimes.length
          : null;

      const createdIssues = issuesByReporter.get(m.user_id) ?? [];

      const works = memberAssignments
        .map((a) => {
          const iss = issueById.get(a.issue_id);
          const project = iss ? projectById.get(iss.project_id) : undefined;
          return {
            id: a.id,
            issue_id: a.issue_id,
            issue_key: iss && project ? `${project.key}-${iss.issue_number}` : a.issue_id,
            issue_title: iss?.title ?? "Unknown issue",
            status: a.status,
            submit_count: a.submit_count ?? 0,
            resubmit_count: a.resubmit_count ?? 0,
            assigned_at: a.created_at,
            submitted_at: a.submitted_at,
            rejection_reason: a.rejection_reason,
          };
        })
        .sort((a, b) => b.assigned_at.localeCompare(a.assigned_at));

      const submitCount = memberAssignments.reduce((s, a) => s + (a.submit_count ?? 0), 0);
      const resubmitCount = memberAssignments.reduce((s, a) => s + (a.resubmit_count ?? 0), 0);

      return {
        user: info,
        role: m.role,
        assigned: memberAssignments.length,
        pending,
        submitted,
        approved,
        rejected,
        in_review: submitted,
        completion_rate: memberAssignments.length ? Math.round((approved / memberAssignments.length) * 100) : 0,
        avg_approval_hours: avgApproval !== null ? Math.round(avgApproval * 10) / 10 : null,
        assigned_work: memberAssignments.length,
        created_issues: createdIssues.length,
        submit_count: submitCount,
        resubmit_count: resubmitCount,
        raised: createdIssues.map((i) => {
          const project = projectById.get(i.project_id);
          return {
            id: i.id,
            key: project ? `${project.key}-${i.issue_number}` : i.id,
            title: i.title,
            status: i.status,
            created_at: i.created_at,
          };
        }),
        works,
      };
    });

    rows.sort((a, b) => b.approved - a.approved || b.assigned - a.assigned);

    const scope = admin ? "all" : lead ? "employees" : "self";
    return NextResponse.json({ scope, viewer_role: myRole, rows });
  } catch (err) {
    return handleApiError(err);
  }
}
