import { ATTACHMENT_PARSER_LIMITS, AttachmentParserCategorySchema } from '@nexttime/shared';

/**
 * The process that reads one file (design §6.4 step 3): started by the parent as another user, with
 * Node's permission model allowing it to read only the application directory, no code generation
 * from strings, and a heap of `ATTACHMENT_PARSER_LIMITS.childHeapMib`. The file comes on stdin, its
 * category as the one argument; the answer goes to stdout as one JSON document, and the process
 * exits 0. Any other end — a non-zero exit, a signal, output that is not the answer — the parent
 * maps itself. Nothing a library prints reaches stdout: every console method is silenced before
 * anything is loaded, and stderr is discarded by the parent (I-AP6).
 */

for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table'] as const) {
  console[method] = () => undefined;
}

const EXIT_BAD_CATEGORY = 2;
const EXIT_TOO_LARGE = 3;

function readStdin(): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    process.stdin.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > ATTACHMENT_PARSER_LIMITS.requestBytes) {
        process.exit(EXIT_TOO_LARGE);
      }
      chunks.push(chunk);
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks, size)));
    process.stdin.on('error', reject);
  });
}

async function main(): Promise<void> {
  const category = AttachmentParserCategorySchema.safeParse(process.argv[2]);
  if (!category.success) process.exit(EXIT_BAD_CATEGORY);
  const bytes = await readStdin();
  const { readAttachment } = await import('./read.js');
  const result = await readAttachment(bytes, category.data);
  process.stdout.write(JSON.stringify(result), () => process.exit(0));
}

main().catch(() => process.exit(1));
