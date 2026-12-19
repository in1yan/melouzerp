import { NextResponse } from "next/server";
import { z } from "zod";
import { mutate, nowISO, readConsistent } from "@/lib/store";
import { requireMember, handleApiError, parseBody, ApiError } from "@/lib/api";
import { isAdminRole } from "@/lib/auth";
import { logActivity, notify, issueKey } from "@/lib/domain";
import type { Issue } from "@/lib/types";
import { deleteAttachmentFiles } from "@/lib/attachments";

type Ctx = { params: Promise<{ id: string }> };

async function loadIssue(id: string) {
  return readConsistent(async (read) => {
    const [issue] = await read("issues", { _id: id });
    if (!issue) throw new ApiError(404, "Issue not found");
    const [project] = await read("projects", { _id: issue.project_id });
    if (!project) throw new ApiError(404, "Issue's project no longer exists");
    return { issue, project };
  });
}

export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const { issue, project } = await loadIssue(id);
    await requireMember(project.workspace_id);
    const detail = await readConsistent(async (read) => {
      const [children, comments, assignments, parentRows] = await Promise.all([
        read("issues", { parent_id: id }),
        read("comments", { issue_id: id }),
        read("issue_assignments", { issue_id: id }),
        issue.parent_id ? read("issues", { _id: issue.parent_id }) : Promise.resolve([]),
      ]);
      const parent = parentRows[0] ?? null;
      const userIds = [...new Set([
        issue.assignee_id,
        issue.reporter_id,
        ...children.flatMap((child) => [child.assignee_id, child.reporter_id]),
        ...assignments.flatMap((assignment) => [assignment.user_id, assignment.assigned_by]),
        ...comments.map((comment) => comment.user_id),
      ].filter((userId): userId is string => Boolean(userId)))];
      const projectIds = [...new Set([
        issue.project_id,
        ...children.map((child) => child.project_id),
        ...(parent ? [parent.project_id] : []),
      ])];
      const assignmentIds = assignments.map((assignment) => assignment.id);
      const [users, projects, attachments] = await Promise.all([
        userIds.length ? read("users", { _id: { $in: userIds } }) : Promise.resolve([]),
        read("projects", { _id: { $in: projectIds } }),
        assignmentIds.length
          ? read("submission_attachments", { assignment_id: { $in: assignmentIds } })
          : Promise.resolve([]),
      ]);
      const userById = new Map(users.map((user) => [user.id, user]));
      const projectById = new Map(projects.map((item) => [item.id, item]));
      const attachmentsByAssignment = new Map<string, typeof attachments>();
      for (const attachment of attachments) {
        const rows = attachmentsByAssignment.get(attachment.assignment_id) ?? [];
        rows.push(attachment);
        attachmentsByAssignment.set(attachment.assignment_id, rows);
      }
      const liteUser = (userId: string | null) => {
        const user = userId ? userById.get(userId) : undefined;
        return user
          ? { id: user.id, name: user.name, email: user.email, avatar_color: user.avatar_color }
          : null;
      };
      const keyFor = (target: Issue) => {
        const targetProject = projectById.get(target.project_id);
        return targetProject ? `${targetProject.key}-${target.issue_number}` : target.id;
      };

      return {
        key: keyFor(issue),
        assignee: liteUser(issue.assignee_id),
        reporter: liteUser(issue.reporter_id),
        parent: parent ? { id: parent.id, title: parent.title, key: keyFor(parent) } : null,
        children: children.map((child) => ({
          ...child,
          key: keyFor(child),
          assignee: liteUser(child.assignee_id),
          reporter: liteUser(child.reporter_id),
        })),
        comments: comments
          .sort((a, b) => a.created_at.localeCompare(b.created_at))
          .map((comment) => ({ ...comment, user: liteUser(comment.user_id) })),
        assignments: assignments.map((assignment) => {
          const user = userById.get(assignment.user_id);
          const assigner = userById.get(assignment.assigned_by);
          return {
            ...assignment,
            assignee: user
              ? { id: user.id, name: user.name, avatar_color: user.avatar_color }
              : null,
            assigner: assigner ? { id: assigner.id, name: assigner.name } : null,
            attachments: (attachmentsByAssignment.get(assignment.id) ?? []).map((attachment) => ({
              id: attachment.id,
              filename: attachment.filename,
              content_type: attachment.content_type,
              size: attachment.size,
              uploaded_at: attachment.uploaded_at,
            })),
          };
        }),
      };
    });
    return NextResponse.json({
      ...issue,
      key: detail.key,
      project: { id: project.id, name: project.name, key: project.key, workspace_id: project.workspace_id },
      assignee: detail.assignee,
      reporter: detail.reporter,
      parent: detail.parent,
      children: detail.children,
      comments: detail.comments,
      assignments: detail.assignments,
    });
  } catch (err) {
    return handleApiError(err);
  }
}

const patchSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(300).optional(),
  description: z.string().max(10000).optional(),
  status: z.enum(["backlog", "todo", "in_progress", "review", "done"]).optional(),
  priority: z.enum(["urgent", "high", "medium", "low", "none"]).optional(),
  assignee_id: z.string().nullable().optional(),
  due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  labels: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  order: z.number().finite().optional(),
  parent_id: z.string().nullable().optional(),
});

export async function PATCH(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const { issue, project } = await loadIssue(id);
    const { user } = await requireMember(project.workspace_id);
    const body = await parseBody(req, patchSchema);

    if (body.status !== undefined && body.status !== issue.status &&
        user.id !== issue.reporter_id && user.id !== issue.assignee_id) {
      throw new ApiError(403, "Only the issue creator or assignee can change its status");
    }

    const assigneeId = body.assignee_id;
    if (assigneeId) {
      const isMember = await readConsistent(async (read) => {
        const [membership] = await read("workspace_members", {
          workspace_id: project.workspace_id,
          user_id: assigneeId,
        });
        return Boolean(membership);
      });
      if (!isMember) throw new ApiError(400, "Assignee is not a member of this workspace");
    }

    const changes: string[] = [];
    const updated = await mutate((db) => {
      const i = db.issues.find((x) => x.id === id)!;
      if (body.title !== undefined && body.title !== i.title) { changes.push("title"); i.title = body.title; }
      if (body.description !== undefined && body.description !== i.description) { changes.push("description"); i.description = body.description; }
      if (body.status !== undefined && body.status !== i.status) { changes.push("status"); i.status = body.status; }
      if (body.priority !== undefined && body.priority !== i.priority) { changes.push("priority"); i.priority = body.priority; }
      if (body.assignee_id !== undefined && body.assignee_id !== i.assignee_id) { changes.push("assignee"); i.assignee_id = body.assignee_id; }
      if (body.due_date !== undefined && body.due_date !== i.due_date) { changes.push("due date"); i.due_date = body.due_date; }
      if (body.start_date !== undefined && body.start_date !== i.start_date) { changes.push("start date"); i.start_date = body.start_date; }
      if (body.labels !== undefined) { changes.push("labels"); i.labels = body.labels; }
      if (body.order !== undefined && body.order !== i.order) { i.order = body.order; }
      if (body.parent_id !== undefined && body.parent_id !== i.parent_id) { changes.push("parent"); i.parent_id = body.parent_id; }
      i.updated_at = nowISO();

      if (changes.length) {
        logActivity(db, {
          workspace_id: project.workspace_id,
          user_id: user.id,
          action: "issue.updated",
          entity_type: "issue",
          entity_id: id,
          summary: `${user.name} updated ${issueKey(db, i)} (${changes.join(", ")})`,
        });
      }
      if (body.assignee_id !== undefined && body.assignee_id && body.assignee_id !== issue.assignee_id && body.assignee_id !== user.id) {
        notify(db, {
          user_id: body.assignee_id,
          title: "You were assigned an issue",
          message: `${user.name} assigned you ${issueKey(db, i)}: ${i.title}`,
          link: `/dashboard/issues?issue=${id}`,
        });
      }
      if (body.status === "done" && issue.status !== "done" && i.assignee_id && i.assignee_id !== user.id) {
        notify(db, {
          user_id: i.assignee_id,
          title: "Issue completed",
          message: `${user.name} marked ${issueKey(db, i)} as done`,
          link: `/dashboard/issues?issue=${id}`,
        });
      }
      return i;
    });
    return NextResponse.json(updated);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const { issue, project } = await loadIssue(id);
    const { user, role } = await requireMember(project.workspace_id);
    if (!isAdminRole(role) && user.id !== issue.reporter_id) {
      throw new ApiError(403, "Only the person who created this issue or an admin can delete it");
    }
    const removedFileIds = await mutate((db) => {
      const childIds = db.issues.filter((i) => i.parent_id === id).map((i) => i.id);
      const allIds = [id, ...childIds];
      const assignmentIds = db.issue_assignments
        .filter((a) => allIds.includes(a.issue_id))
        .map((a) => a.id);
      const removedAttachments = db.submission_attachments.filter((att) =>
        assignmentIds.includes(att.assignment_id)
      );
      db.issues = db.issues.filter((i) => !allIds.includes(i.id));
      db.comments = db.comments.filter((c) => !allIds.includes(c.issue_id));
      db.issue_assignments = db.issue_assignments.filter((a) => !assignmentIds.includes(a.id));
      db.submission_attachments = db.submission_attachments.filter(
        (att) => !assignmentIds.includes(att.assignment_id)
      );
      logActivity(db, {
        workspace_id: project.workspace_id,
        user_id: user.id,
        action: "issue.deleted",
        entity_type: "issue",
        entity_id: id,
        summary: `${user.name} deleted ${issueKey(db, issue)} "${issue.title}"`,
      });
      return removedAttachments.map((att) => att.id);
    });
    await deleteAttachmentFiles(removedFileIds);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
