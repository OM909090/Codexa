import test from 'node:test'
import assert from 'node:assert/strict'
import {
  computeDistanceFromBottom,
  isNearBottom,
  nextPinnedStateOnScroll
} from './stickToBottom'

test('computeDistanceFromBottom clamps negative overscroll to 0', () => {
  assert.equal(
    computeDistanceFromBottom({ scrollHeight: 1000, scrollTop: 600, clientHeight: 400 }),
    0
  )
  assert.equal(
    computeDistanceFromBottom({ scrollHeight: 1000, scrollTop: 620, clientHeight: 400 }),
    0
  )
  assert.equal(
    computeDistanceFromBottom({ scrollHeight: 2000, scrollTop: 400, clientHeight: 600 }),
    1000
  )
})

test('nextPinnedStateOnScroll detaches immediately when user scrolls UP', () => {
  const next = nextPinnedStateOnScroll({
    prevScrollTop: 1400,
    scrollTop: 1320,
    scrollHeight: 2000,
    clientHeight: 600,
    wasPinned: true
  })
  assert.equal(next, false)
})

test('nextPinnedStateOnScroll stays detached while user browses higher up', () => {
  const next = nextPinnedStateOnScroll({
    prevScrollTop: 400,
    scrollTop: 550,
    scrollHeight: 2000,
    clientHeight: 600,
    wasPinned: false
  })
  assert.equal(next, false)
})

test('nextPinnedStateOnScroll re-attaches when user scrolls back near the bottom', () => {
  const next = nextPinnedStateOnScroll({
    prevScrollTop: 1100,
    scrollTop: 1350,
    scrollHeight: 2000,
    clientHeight: 600,
    wasPinned: false,
    threshold: 80
  })
  assert.equal(next, true)
  assert.equal(isNearBottom({ scrollHeight: 2000, scrollTop: 1350, clientHeight: 600 }, 80), true)
})

test('nextPinnedStateOnScroll stays pinned when content grows tall in a single tick without upward scroll', () => {
  // Container grew from 1000 to 2500 while user stayed at scrollTop=600 (did not scroll up)
  const next = nextPinnedStateOnScroll({
    prevScrollTop: 600,
    scrollTop: 600,
    scrollHeight: 2500,
    clientHeight: 400,
    wasPinned: true
  })
  assert.equal(next, true)
})
