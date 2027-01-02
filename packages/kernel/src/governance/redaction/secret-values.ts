/**
 * The secret-value primitives live in `@nexttime/shared/redaction`: the graph store applies them at
 * its write point (review of #549), and so does what runs beside an agent. Re-exported here so
 * governance/redaction stays the one import for everything above the substrate.
 */
export * from '@nexttime/shared/redaction';
