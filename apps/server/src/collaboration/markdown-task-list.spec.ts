import { markdownToHtml } from '@docmost/editor-ext';
import { htmlToJson, jsonToMarkdown } from './collaboration.util';

// Task list items must keep inline formatting and nesting when exported to
// Markdown (used by Markdown export and the MCP read_page tool).

const text = (value: string, marks?: string[]) => ({
  type: 'text',
  text: value,
  ...(marks && { marks: marks.map((type) => ({ type })) }),
});
const paragraph = (...content: object[]) => ({ type: 'paragraph', content });
const taskItem = (checked: boolean, ...content: object[]) => ({
  type: 'taskItem',
  attrs: { checked },
  content,
});
const taskList = (...content: object[]) => ({ type: 'taskList', content });
const doc = (...content: object[]) => ({ type: 'doc', content });

describe('jsonToMarkdown task lists', () => {
  it('keeps bold and other marks inside task items', () => {
    const md = jsonToMarkdown(
      doc(
        taskList(
          taskItem(true, paragraph(text('Lesson 1', ['bold']), text(': vectors'))),
          taskItem(false, paragraph(text('Lesson 2', ['italic']), text(' and '), text('code', ['code']))),
        ),
      ),
    );
    expect(md).toBe('- [x] **Lesson 1**: vectors\n- [ ] _Lesson 2_ and `code`');
  });

  it('indents nested task lists under their parent item', () => {
    const md = jsonToMarkdown(
      doc(
        taskList(
          taskItem(
            true,
            paragraph(text('Lesson 3', ['bold'])),
            taskList(
              taskItem(true, paragraph(text('Extra: '), text('transpose', ['bold']))),
              taskItem(false, paragraph(text('Deeper')), taskList(taskItem(false, paragraph(text('Deepest'))))),
            ),
          ),
          taskItem(false, paragraph(text('Lesson 4'))),
        ),
      ),
    );
    expect(md).toBe(
      [
        '- [x] **Lesson 3**',
        '  - [x] Extra: **transpose**',
        '  - [ ] Deeper',
        '    - [ ] Deepest',
        '- [ ] Lesson 4',
      ].join('\n'),
    );
  });

  it('handles empty task items and bullet lists inside task items', () => {
    const md = jsonToMarkdown(
      doc(
        taskList(
          taskItem(false, paragraph()),
          taskItem(
            true,
            paragraph(text('Parent')),
            { type: 'bulletList', content: [{ type: 'listItem', content: [paragraph(text('note'))] }] },
          ),
        ),
      ),
    );
    expect(md).toBe('- [ ] \n- [x] Parent\n  - note');
  });

  it('round-trips nesting, checked state and marks through Markdown', async () => {
    const original = doc(
      taskList(
        taskItem(true, paragraph(text('Top', ['bold'])), taskList(taskItem(false, paragraph(text('Child'))))),
      ),
    );
    const md = jsonToMarkdown(original);
    const back = htmlToJson(await markdownToHtml(md));
    const top = back.content[0];
    expect(top.type).toBe('taskList');
    expect(top.content[0].attrs.checked).toBe(true);
    expect(top.content[0].content[0].content[0].marks[0].type).toBe('bold');
    const nested = top.content[0].content[1];
    expect(nested.type).toBe('taskList');
    expect(nested.content[0].attrs.checked).toBe(false);
    expect(nested.content[0].content[0].content[0].text).toBe('Child');
  });
});
