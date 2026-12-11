<script setup lang="ts">
// AppIcon: renders a named icon from the central `ICONS` map (see
// `src/domain/icons.ts` for the drawing rules). Every symbol in the app goes
// through this component so the icon language stays consistent. Size, gap
// and stroke come from the design tokens `--icon-size`, `--icon-trail` and
// `--icon-stroke`; icons inherit the text colour.
//
// Without `label` the icon is decorative (`aria-hidden`). With `label` it is
// announced as an image — use that for icon-only meaning (status markers).
// Unknown names render an empty placeholder to keep the layout stable.

import { ICONS } from '../domain/icons'

defineProps<{
  name: string
  label?: string
}>()
</script>

<template>
  <svg
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-linecap="round"
    stroke-linejoin="round"
    :aria-hidden="label ? undefined : 'true'"
    :role="label ? 'img' : undefined"
    :aria-label="label"
    class="app-icon"
    :data-icon="name"
  >
    <!-- eslint-disable-next-line vue/no-v-html -->
    <g v-html="ICONS[name] ?? ''" />
  </svg>
</template>

<style scoped>
.app-icon {
  width: var(--icon-size, 1.2em);
  height: var(--icon-size, 1.2em);
  stroke-width: var(--icon-stroke, 1.75);
  vertical-align: -0.22em;
  flex: none;
  /* Flex parents with `gap` (buttons, menu rows) set --icon-trail: 0. */
  margin-right: var(--icon-trail, 0.5em);
}
/* Tiny dots are drawn as r<=1 circles and should read as filled points. */
.app-icon :deep(circle[r='0.75']),
.app-icon :deep(circle[r='1']) {
  fill: currentColor;
}
</style>
