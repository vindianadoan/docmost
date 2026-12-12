import { Injectable } from '@nestjs/common';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { JSONContent } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { User } from '@docmost/db/types/entity.types';
import { PageService } from '../../core/page/services/page.service';
import { EnvironmentService } from '../environment/environment.service';
import { jsonToMarkdown, jsonToText } from '../../collaboration/collaboration.util';
import {
  loadStoredPageYDoc,
  readPageYDoc,
} from '../../collaboration/yjs-page-content';
import {
  computeBlockRefs,
  editableDocument,
  pageRevision,
} from '../../collaboration/block-edit/block-refs';
import {
  BlockEdit,
  BlockEditType,
} from '../../collaboration/block-edit/block-edits.types';
import { ApiError, DocmostApiClient } from './docmost-api.client';

const INSTRUCTIONS = `Docmost is a collaborative wiki (Notion-like). Content lives in spaces; pages nest under parent pages.
- Find content with search_pages, or list_spaces then list_pages.
- read_page returns a page as Markdown.
- For small or targeted changes use get_page_blocks then edit_page_blocks: edits are merged live with anyone typing on the page and are rejected (not overwritten) if the page changed since you read it; on "stale_revision" call get_page_blocks again and retry.
- update_page with operation "replace" rewrites the whole body; prefer "append" for logs and notes, and block edits for everything else.
- Page ids may be the UUID or the short slug id from a page URL (…/p/<title>-<slugId>).`;

const EDIT_TYPES = [
  'replace',
  'insert_before',
  'insert_after',
  'delete',
  'move_before',
  'move_after',
  'move_into',
  'replace_text',
] as const satisfies readonly BlockEditType[];

type ToolResult = {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
};

@Injectable()
export class McpToolsService {
  constructor(
    private readonly api: DocmostApiClient,
    private readonly pageService: PageService,
    private readonly environmentService: EnvironmentService,
  ) {}

  /** Build a fresh MCP server bound to one authenticated user. */
  buildServer(user: User): McpServer {
    const server = new McpServer(
      { name: 'docmost', version: '0.1.0' },
      { instructions: INSTRUCTIONS },
    );
    const tool = (
      name: string,
      description: string,
      inputSchema: z.ZodObject<any>,
      run: (args: any) => Promise<unknown>,
      readOnly = false,
    ) =>
      server.registerTool(
        name,
        {
          description,
          inputSchema,
          annotations: { readOnlyHint: readOnly, openWorldHint: false },
        },
        async (args: any) => this.wrap(() => run(args)),
      );

    tool(
      'whoami',
      'Show which Docmost user this connection acts as.',
      z.object({}),
      async () => ({ id: user.id, name: user.name, email: user.email, role: user.role }),
      true,
    );

    tool(
      'list_spaces',
      'List the spaces you are a member of.',
      z.object({}),
      async () => {
        const res = await this.api.post(user, '/spaces', { limit: 100 });
        return (res.items ?? []).map((s: any) => ({
          id: s.id,
          name: s.name,
          slug: s.slug,
          description: s.description || undefined,
          role: s.membership?.role ?? s.role,
        }));
      },
      true,
    );

    tool(
      'list_pages',
      'List pages in a space. Without parentPageId lists the top level; with it, lists that page\'s children.',
      z.object({
        spaceId: z.string().describe('Space id from list_spaces'),
        parentPageId: z.string().optional(),
      }),
      async ({ spaceId, parentPageId }) => {
        const res = await this.api.post(user, '/pages/sidebar-pages', {
          spaceId,
          ...(parentPageId && { pageId: parentPageId }),
        });
        return (res.items ?? res ?? []).map((p: any) => ({
          id: p.id,
          slugId: p.slugId,
          title: p.title || 'Untitled',
          hasChildren: p.hasChildren,
        }));
      },
      true,
    );

    tool(
      'search_pages',
      'Full-text search across pages you can access.',
      z.object({
        query: z.string().min(1),
        spaceId: z.string().optional().describe('Limit to one space'),
        titleOnly: z.boolean().optional(),
      }),
      async ({ query, spaceId, titleOnly }) => {
        const res = await this.api.post(user, '/search', {
          query,
          ...(spaceId && { spaceId }),
          ...(titleOnly && { titleOnly }),
        });
        return (res.items ?? res ?? []).map((p: any) => ({
          id: p.id,
          slugId: p.slugId,
          title: p.title || 'Untitled',
          space: p.space?.name,
          highlight: stripTags(p.highlight),
        }));
      },
      true,
    );

    tool(
      'read_page',
      'Read a page as Markdown, with its title, space, URL and whether you can edit it.',
      z.object({ pageId: z.string() }),
      async ({ pageId }) => {
        const page = await this.pageInfo(user, pageId);
        const content = await this.currentContent(page.id);
        return {
          id: page.id,
          slugId: page.slugId,
          title: page.title || 'Untitled',
          space: page.space ? { id: page.space.id, name: page.space.name } : page.spaceId,
          parentPageId: page.parentPageId,
          url: this.pageUrl(page),
          canEdit: page.permissions?.canEdit ?? false,
          inTrash: Boolean(page.deletedAt),
          updatedAt: page.updatedAt,
          lastUpdatedBy: page.lastUpdatedBy?.name,
          markdown: content ? jsonToMarkdown(content) : '',
        };
      },
      true,
    );

    tool(
      'get_page_blocks',
      'List a page\'s blocks with refs (b1, b2, …) and the page revision, for use with edit_page_blocks. Nested blocks are indented.',
      z.object({ pageId: z.string() }),
      async ({ pageId }) => {
        const page = await this.pageInfo(user, pageId);
        const json = await this.currentContent(page.id);
        const doc = editableDocument(json ?? { type: 'doc', content: [] });
        const refs = computeBlockRefs(doc);
        const lines: string[] = [];
        for (const { ref, node, path } of refs.byRef.values()) {
          lines.push(
            `${'  '.repeat(path.length - 1)}${ref} ${node.type.name}${describe(node)}`,
          );
        }
        return {
          pageId: page.id,
          title: page.title || 'Untitled',
          revision: pageRevision(doc),
          canEdit: page.permissions?.canEdit ?? false,
          blocks: lines.join('\n'),
        };
      },
      true,
    );

    tool(
      'edit_page_blocks',
      `Apply precise edits to a page, merged live with other editors. Get refs and revision from get_page_blocks first.
Edit types:
- replace / insert_before / insert_after: "markdown" is the new content (may be several blocks). replace may span ref..endRef.
- delete: removes ref (or ref..endRef).
- replace_text: change "oldText" to "newText" inside block ref (use "occurrence" if oldText appears more than once).
- move_before / move_after: move ref (..endRef) next to targetRef. move_into: move into container targetRef at position start|end.
All edits in one call apply atomically against the same revision.`,
      z.object({
        pageId: z.string(),
        revision: z.string().describe('From get_page_blocks'),
        edits: z
          .array(
            z.object({
              type: z.enum(EDIT_TYPES),
              ref: z.string(),
              endRef: z.string().optional(),
              targetRef: z.string().optional(),
              position: z.enum(['start', 'end']).optional(),
              markdown: z.string().optional(),
              oldText: z.string().optional(),
              newText: z.string().optional(),
              occurrence: z.number().int().positive().optional(),
            }),
          )
          .min(1),
      }),
      async ({ pageId, revision, edits }) => {
        const page = await this.pageInfo(user, pageId);
        if (!page.permissions?.canEdit) {
          throw new Error('You do not have permission to edit this page.');
        }
        const blockEdits: BlockEdit[] = [];
        for (const e of edits) {
          const { markdown, ...rest } = e;
          const edit: BlockEdit = { ...rest };
          if (['replace', 'insert_before', 'insert_after'].includes(e.type)) {
            if (markdown === undefined) {
              throw new Error(`Edit "${e.type}" on ${e.ref} needs markdown.`);
            }
            edit.content = await this.markdownToNodes(markdown);
          }
          blockEdits.push(edit);
        }
        const result = await this.pageService.applyBlockEdits(
          page.id,
          blockEdits,
          user,
          revision,
        );
        if (result.ok === false) {
          throw new Error(
            `${result.code ?? 'edit_failed'}: ${result.error}` +
              (result.currentRevision ? ` (current revision ${result.currentRevision})` : ''),
          );
        }
        return {
          ok: true,
          revision: result.contentRevision,
          insertedRefs: result.insertedRefs,
          note: 'Refs may have shifted; call get_page_blocks before further ref-based edits.',
        };
      },
    );

    tool(
      'create_page',
      'Create a page from Markdown. Put it under parentPageId to nest it.',
      z.object({
        spaceId: z.string(),
        title: z.string(),
        markdown: z.string().optional(),
        parentPageId: z.string().optional(),
      }),
      async ({ spaceId, title, markdown, parentPageId }) => {
        const page = await this.api.post(user, '/pages/create', {
          spaceId,
          title,
          ...(parentPageId && { parentPageId }),
          ...(markdown && { content: markdown, format: 'markdown' }),
        });
        return { id: page.id, slugId: page.slugId, title: page.title, url: this.pageUrl(page) };
      },
    );

    tool(
      'update_page',
      'Change a page\'s title and/or body. operation: "append" (default) or "prepend" adds Markdown; "replace" rewrites the whole body. Prefer edit_page_blocks for targeted changes.',
      z.object({
        pageId: z.string(),
        title: z.string().optional(),
        markdown: z.string().optional(),
        operation: z.enum(['append', 'prepend', 'replace']).optional(),
      }),
      async ({ pageId, title, markdown, operation }) => {
        const page = await this.pageInfo(user, pageId);
        if (title === undefined && markdown === undefined) {
          throw new Error('Nothing to update: give a title and/or markdown.');
        }
        const updated = await this.api.post(user, '/pages/update', {
          pageId: page.id,
          ...(title !== undefined && { title }),
          ...(markdown !== undefined && {
            content: markdown,
            format: 'markdown',
            operation: operation ?? 'append',
          }),
        });
        return { ok: true, id: page.id, title: updated?.title ?? title, url: this.pageUrl(page) };
      },
    );

    tool(
      'delete_page',
      'Move a page (and its children) to the space trash. It can be restored from the trash in Docmost.',
      z.object({ pageId: z.string() }),
      async ({ pageId }) => {
        const page = await this.pageInfo(user, pageId);
        await this.api.post(user, '/pages/delete', { pageId: page.id });
        return { ok: true, movedToTrash: page.title || 'Untitled' };
      },
    );

    tool(
      'list_comments',
      'List comments on a page.',
      z.object({ pageId: z.string() }),
      async ({ pageId }) => {
        const page = await this.pageInfo(user, pageId);
        const res = await this.api.post(user, '/comments', { pageId: page.id, limit: 100 });
        return (res.items ?? []).map((c: any) => ({
          id: c.id,
          parentCommentId: c.parentCommentId ?? undefined,
          author: c.creator?.name,
          text: commentText(c.content),
          selection: c.selection ?? undefined,
          resolved: Boolean(c.resolvedAt),
          createdAt: c.createdAt,
        }));
      },
      true,
    );

    tool(
      'add_comment',
      'Add a page comment, or reply to a comment with parentCommentId.',
      z.object({
        pageId: z.string(),
        text: z.string().min(1),
        parentCommentId: z.string().optional(),
      }),
      async ({ pageId, text, parentCommentId }) => {
        const page = await this.pageInfo(user, pageId);
        const doc = {
          type: 'doc',
          content: text.split(/\n{2,}/).map((para) => ({
            type: 'paragraph',
            content: para ? [{ type: 'text', text: para }] : [],
          })),
        };
        const comment = await this.api.post(user, '/comments/create', {
          pageId: page.id,
          content: JSON.stringify(doc),
          type: 'page',
          ...(parentCommentId && { parentCommentId }),
        });
        return { ok: true, id: comment?.id };
      },
    );

    return server;
  }

  // ---------- helpers ----------

  private async wrap(fn: () => Promise<unknown>): Promise<ToolResult> {
    try {
      const out = await fn();
      return {
        content: [
          { type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 1) },
        ],
      };
    } catch (err) {
      const message =
        err instanceof ApiError || err instanceof Error ? err.message : String(err);
      return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
    }
  }

  /** Page metadata + permissions, through the API so view access is enforced. */
  private pageInfo(user: User, pageId: string): Promise<any> {
    return this.api.post(user, '/pages/info', { pageId, includeSpace: true });
  }

  /** Live collaborative content if the page is open somewhere, else the stored copy. */
  private async currentContent(pageId: string): Promise<JSONContent | null> {
    const live = await this.pageService.getLiveContent(pageId);
    if (live) return live;
    const page = await this.pageService.findById(pageId, true, true);
    if (!page?.ydoc && !page?.content) return null;
    const ydoc = loadStoredPageYDoc(page);
    try {
      return readPageYDoc(ydoc);
    } finally {
      ydoc.destroy();
    }
  }

  private async markdownToNodes(markdown: string): Promise<JSONContent[]> {
    const doc = await this.pageService.parseProsemirrorContent(markdown, 'markdown');
    return doc?.content ?? [];
  }

  private pageUrl(page: { slugId?: string }): string | undefined {
    if (!page?.slugId) return undefined;
    return `${this.environmentService.getAppUrl().replace(/\/$/, '')}/p/${page.slugId}`;
  }
}

function describe(node: Node): string {
  // List/task items usually wrap one paragraph: show its text inline.
  if (
    (node.type.name === 'listItem' || node.type.name === 'taskItem') &&
    node.firstChild?.isTextblock
  ) {
    const checked = node.type.name === 'taskItem' ? (node.attrs.checked ? ' [x]' : ' [ ]') : '';
    const text = node.firstChild.textContent.replace(/\s+/g, ' ').trim();
    return `${checked}: ${text.length > 300 ? text.slice(0, 300) + '…' : text}`;
  }
  if (node.isTextblock || node.isLeaf) {
    const text = node.textContent.replace(/\s+/g, ' ').trim();
    const attrs =
      node.type.name === 'heading' ? ` h${node.attrs.level}` : '';
    if (!text) return attrs;
    return `${attrs}: ${text.length > 300 ? text.slice(0, 300) + '…' : text}`;
  }
  return ` (${node.childCount} ${node.childCount === 1 ? 'child' : 'children'})`;
}

function stripTags(html?: string): string | undefined {
  return html?.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() || undefined;
}

function commentText(content: unknown): string {
  try {
    const json = typeof content === 'string' ? JSON.parse(content) : content;
    return jsonToText(json as JSONContent).trim();
  } catch {
    return String(content ?? '');
  }
}
