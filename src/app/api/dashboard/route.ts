import { NextResponse } from "next/server";
import { requireMember, handleApiError, ApiError } from "@/lib/api";
import { readConsistent } from "@/lib/store";

export async function GET(req: Request) {
  try {
    const workspaceId = new URL(req.url).searchParams.get("workspace");
    if (!workspaceId) throw new ApiError(400, "workspace query parameter is required");
    const { user, role } = await requireMember(workspaceId);

    const data = await readConsistent(async (read) => {
      const [projects, members, activities] = await Promise.all([
        read("projects", { workspace_id: workspaceId }),
        read("workspace_members", { workspace_id: workspaceId }),
        read("activities", { workspace_id: workspaceId }),
      ]);
      const projectIds = projects.map((project) => project.id);
      const issues = projectIds.length
        ? await read("issues", { project_id: { $in: projectIds } })
        : [];
      const userIds = [...new Set([
        ...members.map((member) => member.user_id),
        ...issues.map((issue) => issue.assignee_id).filter((id): id is string => Boolean(id)),
        ...activities.map((activity) => activity.user_id).filter((id): id is string => Boolean(id)),
      ])];
      const users = userIds.length ? await read("users", { _id: { $in: userIds } }) : [];
      return { projects, members, activities, issues, users };
    });
    const { projects, members, activities, issues, users } = data;
    const projectIds = projects.map((p) => p.id);
    const projectById = new Map(projects.map((project) => [project.id, project]));
    const userById = new Map(users.map((u) => [u.id, u]));
    const issuesByProject = new Map<string, typeof issues>();
    const openIssuesByAssignee = new Map<string, number>();
    const today = new Date().toISOString().slice(0, 10);

    const byStatus: Record<string, number> = {
      backlog: 0, todo: 0, in_progress: 0, review: 0, done: 0,
    };
    let overdue = 0;
    let dueSoon = 0;
    const in7 = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    for (const i of issues) {
      const projectIssues = issuesByProject.get(i.project_id) ?? [];
      projectIssues.push(i);
      issuesByProject.set(i.project_id, projectIssues);
      byStatus[i.status] = (byStatus[i.status] ?? 0) + 1;
      if (i.status !== "done" && i.assignee_id) {
        openIssuesByAssignee.set(i.assignee_id, (openIssuesByAssignee.get(i.assignee_id) ?? 0) + 1);
      }
      if (i.due_date && i.status !== "done") {
        if (i.due_date < today) overdue++;
        else if (i.due_date <= in7) dueSoon++;
      }
    }

    const memberIds = members.map((m) => m.user_id);
    const recentIssues = [...issues]
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, 8)
      .map((i) => {
        const p = projectById.get(i.project_id)!;
        const assignee = i.assignee_id ? userById.get(i.assignee_id) ?? null : null;
        return {
          id: i.id,
          key: `${p.key}-${i.issue_number}`,
          title: i.title,
          status: i.status,
          priority: i.priority,
          due_date: i.due_date,
          project: { id: p.id, name: p.name, key: p.key },
          assignee: assignee ? { id: assignee.id, name: assignee.name, avatar_color: assignee.avatar_color } : null,
        };
      });

    const recentActivity = activities
      .slice(0, 12)
      .map((a) => ({
        id: a.id,
        summary: a.summary,
        entity_type: a.entity_type,
        created_at: a.created_at,
        user: a.user_id && userById.has(a.user_id)
          ? {
              id: a.user_id,
              name: userById.get(a.user_id)!.name,
              avatar_color: userById.get(a.user_id)!.avatar_color,
            }
          : null,
      }));

    const projectStats = projects
      .map((p) => {
        const pIssues = issuesByProject.get(p.id) ?? [];
        const done = pIssues.filter((i) => i.status === "done").length;
        return {
          id: p.id,
          name: p.name,
          key: p.key,
          status: p.status,
          issue_count: pIssues.length,
          done_count: done,
          progress: pIssues.length ? Math.round((done / pIssues.length) * 100) : 0,
        };
      })
      .sort((a, b) => b.issue_count - a.issue_count)
      .slice(0, 6);

    const workload = memberIds
      .map((id) => {
        const u = userById.get(id);
        if (!u) return null;
        return {
          id: u.id,
          name: u.name,
          avatar_color: u.avatar_color,
          open_issues: openIssuesByAssignee.get(id) ?? 0,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.open_issues - a.open_issues);

    const total = issues.length;
    const completed = byStatus.done;
    return NextResponse.json({
      role,
      viewer: { id: user.id, name: user.name },
      stats: {
        total_issues: total,
        completed,
        in_progress: byStatus.in_progress + byStatus.review,
        overdue,
        due_soon: dueSoon,
        projects: projectIds.length,
        members: memberIds.length,
        completion_rate: total ? Math.round((completed / total) * 100) : 0,
      },
      by_status: byStatus,
      recent_issues: recentIssues,
      recent_activity: recentActivity,
      projects: projectStats,
      workload,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
