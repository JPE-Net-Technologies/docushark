/**
 * Languages offered in the code block's language picker (registered with
 * lowlight in CodeBlockExtension; `xml` also highlights `html` via its alias).
 * `plaintext` disables highlighting.
 *
 * Its own module so the node view can read it when it loads: CodeBlockExtension
 * imports the node view, so importing this from there was a cycle, and the
 * editor failed to start (DSK-93).
 */
export const CODE_BLOCK_LANGUAGES = [
  'plaintext', 'bash', 'c', 'cpp', 'csharp', 'css', 'go', 'html', 'java',
  'javascript', 'json', 'markdown', 'python', 'rust', 'sql', 'typescript',
  'xml', 'yaml',
] as const;
