import { describe, expect, it } from 'vitest';
import { ParseFailure } from '../failure.js';
import { cfb } from '../testing/cfb.js';
import { CFB_SIGNATURE, hasEncryptedPackage, isCompoundFile } from './cfb.js';

const damagedError = (run: () => unknown): void => {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ParseFailure);
  expect((thrown as ParseFailure).reason).toBe('damaged');
};

/** The file's second sector (index 1) is its directory; entry `index` starts here. */
const DIRECTORY = 512 * 2;
const entryAt = (index: number): number => DIRECTORY + index * 128;

describe('a compound file (design §8 加密)', () => {
  it('is recognised by its signature alone', () => {
    expect(isCompoundFile(cfb([]))).toBe(true);
    expect(isCompoundFile(Buffer.concat([CFB_SIGNATURE.subarray(0, 7)]))).toBe(false);
    expect(isCompoundFile(Buffer.from('PK\u0003\u0004 not a compound file'))).toBe(false);
  });

  it('is an encrypted Office file when its root holds an EncryptedPackage stream', () => {
    expect(hasEncryptedPackage(cfb(['EncryptionInfo', 'EncryptedPackage']))).toBe(true);
    expect(hasEncryptedPackage(cfb(['EncryptedPackage', 'EncryptionInfo']))).toBe(true);
    expect(
      hasEncryptedPackage(cfb(['\u0006DataSpaces', 'EncryptionInfo', 'EncryptedPackage'])),
    ).toBe(true);
  });

  it('is not one without it: an old binary document, an empty root, one only in a storage', () => {
    expect(hasEncryptedPackage(cfb(['WordDocument', '1Table']))).toBe(false);
    expect(hasEncryptedPackage(cfb([]))).toBe(false);
    expect(hasEncryptedPackage(cfb(['EncryptedPackage'], { nested: true }))).toBe(false);
    // The name differs in case: the stream Office writes is exactly `EncryptedPackage`.
    expect(hasEncryptedPackage(cfb(['encryptedpackage']))).toBe(false);
  });

  it('does not take a storage named EncryptedPackage for the stream', () => {
    const file = cfb(['EncryptedPackage']);
    file.writeUInt8(1, entryAt(1) + 0x42);
    expect(hasEncryptedPackage(file)).toBe(false);
  });

  it('is damaged when its header does not hold together', () => {
    damagedError(() => hasEncryptedPackage(cfb([], { badByteOrder: true })));
    damagedError(() => hasEncryptedPackage(cfb([]).subarray(0, 300)));
    damagedError(() => hasEncryptedPackage(Buffer.from('not a compound file at all')));
    const version4 = cfb([]);
    version4.writeUInt16LE(4, 0x1a); // version 4 with version 3's sector size
    damagedError(() => hasEncryptedPackage(version4));
    const moreFat = cfb([]);
    moreFat.writeUInt32LE(99, 0x2c); // more FAT sectors than the file has
    damagedError(() => hasEncryptedPackage(moreFat));
  });

  it('is damaged when its directory does not', () => {
    damagedError(() => hasEncryptedPackage(cfb(['EncryptedPackage'], { loopDirectory: true })));
    damagedError(() =>
      hasEncryptedPackage(cfb(['EncryptedPackage'], { directoryOutOfRange: true })),
    );
    const notRoot = cfb([]);
    notRoot.writeUInt8(1, entryAt(0) + 0x42);
    damagedError(() => hasEncryptedPackage(notRoot));
    const siblingLoop = cfb(['A', 'B']);
    siblingLoop.writeUInt32LE(1, entryAt(2) + 0x48); // B's right sibling is A again
    damagedError(() => hasEncryptedPackage(siblingLoop));
    const pastEntries = cfb(['A']);
    pastEntries.writeUInt32LE(40, entryAt(1) + 0x48); // a sibling past the directory
    damagedError(() => hasEncryptedPackage(pastEntries));
    const oddName = cfb(['A']);
    oddName.writeUInt16LE(3, entryAt(1) + 0x40);
    damagedError(() => hasEncryptedPackage(oddName));
    const longName = cfb(['A']);
    longName.writeUInt16LE(66, entryAt(1) + 0x40);
    damagedError(() => hasEncryptedPackage(longName));
  });

  it('finds the stream through left siblings as well as right ones', () => {
    const file = cfb(['EncryptedPackage', 'WordDocument']);
    // The root's child is WordDocument; EncryptedPackage is only its left sibling.
    file.writeUInt32LE(2, entryAt(0) + 0x4c);
    file.writeUInt32LE(1, entryAt(2) + 0x44);
    file.writeUInt32LE(0xffffffff, entryAt(1) + 0x48);
    expect(hasEncryptedPackage(file)).toBe(true);
  });
});
