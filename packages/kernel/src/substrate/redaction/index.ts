/**
 * substrate/redaction: what counts as a secret-looking value, and the scrubs that replace one — a
 * content primitive with no policy in it (`@nexttime/shared/redaction`), so the substrate's own
 * write points can apply it (the graph store's Fact and observed-Object properties, review of
 * #549). When else to apply it, and what a person must confirm, is governance's
 * (governance/redaction).
 */
export * from '@nexttime/shared/redaction';
export * from './shown-text.js';
