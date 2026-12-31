/**
 * The record of every write a run makes, saved before the first one (BS#2672).
 * JSON lines: a header with the line counts, one line per `labels` row to
 * create, then one per `library` row to fill. Pure.
 */

export interface ManifestLabel {
  /** The id reserved for the new row; `null` in a dry run, which reserves none. */
  id: number | null;
  name: string;
}

export interface ManifestRecord {
  /** `library.id`. */
  id: number;
  legacy_release_id: number;
  label: string;
  /** `null` only in a dry run, for a label not yet created. */
  label_id: number | null;
}

export interface Manifest {
  schema: string;
  mode: 'dry-run' | 'execute';
  /** The `labels` rows the run creates. */
  labels: ManifestLabel[];
  library: ManifestRecord[];
}

/** A manifest of a run that wrote, so every id is known. */
export interface UndoManifest extends Manifest {
  mode: 'execute';
  labels: Array<ManifestLabel & { id: number }>;
  library: Array<ManifestRecord & { label_id: number }>;
}

export function formatManifest({ schema, mode, labels, library }: Manifest): string {
  return [
    { type: 'header', schema, mode, labels: labels.length, library: library.length },
    ...labels.map((label) => ({ type: 'label', ...label })),
    ...library.map((record) => ({ type: 'library', ...record })),
  ]
    .map((line) => `${JSON.stringify(line)}\n`)
    .join('');
}

type Line = Record<string, unknown>;

const parseLine = (line: string, number: number): Line => {
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value === 'object' && value !== null) {
      return value as Line;
    }
  } catch {
    // Reported below, with the line number.
  }
  throw new Error(`manifest line ${number} is not a JSON object`);
};

const isId = (value: unknown): boolean => Number.isInteger(value) && (value as number) > 0;

/**
 * Read the manifest of a run that wrote.
 *
 * @throws on a dry run's manifest, a truncated or edited one, or any other file
 */
export function parseUndoManifest(text: string): UndoManifest {
  const lines = text.split('\n');
  if (lines.pop() !== '') {
    throw new Error('manifest is cut short: missing final newline');
  }
  const [header, ...rest] = lines.map((line, i) => parseLine(line, i + 1));
  if (header?.type !== 'header' || typeof header.schema !== 'string') {
    throw new Error('not a manifest: no header line');
  }
  if (header.mode !== 'execute') {
    throw new Error('this is the manifest of a dry run, which wrote nothing to undo');
  }
  const manifest: UndoManifest = { schema: header.schema, mode: 'execute', labels: [], library: [] };
  rest.forEach(({ type, ...fields }, i) => {
    const { id, name, label, label_id, legacy_release_id } = fields;
    if (type === 'label' && isId(id) && typeof name === 'string') {
      manifest.labels.push({ id: id as number, name });
    } else if (type === 'library' && [id, label_id, legacy_release_id].every(isId) && typeof label === 'string') {
      manifest.library.push(fields as unknown as UndoManifest['library'][number]);
    } else {
      throw new Error(`manifest line ${i + 2} is not a label or a library row`);
    }
  });
  if (manifest.labels.length !== header.labels || manifest.library.length !== header.library) {
    throw new Error('manifest does not hold the line counts its header names');
  }
  return manifest;
}
