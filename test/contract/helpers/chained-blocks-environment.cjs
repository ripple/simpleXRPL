// A Jest environment for suites whose tests build on each other: once a test
// in a `describe` block fails, the rest of that block is skipped rather than
// run against state the failed test left half-made. Other blocks in the file
// still run, and so do the block's own `afterAll` hooks.
//
// Without it, one failure shows up as several: the tests after it fail too, for
// reasons that only point back at the first, and each one waits on the backend
// before it does.
//
// A suite opts in with a docblock at the very top of its file:
//
//   /** @jest-environment ./test/contract/helpers/chained-blocks-environment.cjs */
//
// Tests that sit outside any `describe` block are never skipped.
const { TestEnvironment } = require('jest-environment-node')

/**
 * Whether an event reports a test that failed in its own body, or in a
 * `beforeEach`/`afterEach` hook run for it. A failed `beforeAll` is left to
 * Jest, which already fails the block's tests without running them.
 */
function isTestFailure(event) {
  return (
    event.name === 'test_fn_failure' ||
    (event.name === 'hook_failure' && event.test !== undefined)
  )
}

/** A block as a reader names it: its own title under those of its parents. */
function blockTitle(block) {
  const titles = []
  for (let at = block; at.parent !== undefined; at = at.parent) {
    titles.unshift(at.name)
  }
  return titles.join(' › ')
}

class ChainedBlocksEnvironment extends TestEnvironment {
  constructor(config, context) {
    super(config, context)
    // Each block a test has failed in, with the title of that test.
    this.failedBlocks = new Map()
    // The failed blocks whose skip has been reported.
    this.reported = new Set()
  }

  /** The nearest block around a test that already has a failure, if any. */
  failedBlockAround(test) {
    for (let block = test.parent; block !== undefined; block = block.parent) {
      if (this.failedBlocks.has(block)) {
        return block
      }
    }
    return undefined
  }

  handleTestEvent(event) {
    if (isTestFailure(event)) {
      const block = event.test.parent
      // The file's root block has no parent: tests there stand alone.
      if (block.parent !== undefined && !this.failedBlocks.has(block)) {
        this.failedBlocks.set(block, event.test.name)
      }
      return
    }
    if (event.name !== 'test_start') {
      return
    }
    const failed = this.failedBlockAround(event.test)
    if (failed === undefined) {
      return
    }
    // Jest reads the mode just after this event, so the test never starts.
    event.test.mode = 'skip'
    if (!this.reported.has(failed)) {
      this.reported.add(failed)
      process.stderr.write(
        `\nSkipping the rest of “${blockTitle(failed)}”: ` +
          `“${this.failedBlocks.get(failed)}” failed, and the tests after it build on it.\n`,
      )
    }
  }
}

module.exports = ChainedBlocksEnvironment
