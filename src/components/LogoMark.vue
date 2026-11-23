<script setup lang="ts">
import { useId } from 'vue'
const gid = `cw-g-${useId()}`
</script>

<template>
  <svg viewBox="0 0 64 64" aria-hidden="true">
    <defs>
      <linearGradient :id="gid" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#7c6cff" />
        <stop offset=".5" stop-color="#5b8cff" />
        <stop offset="1" stop-color="#22d3ee" />
      </linearGradient>
    </defs>
    <rect width="64" height="64" rx="18" :fill="`url(#${gid})`" />
    <circle cx="32" cy="34" r="17" fill="none" stroke="#fff" stroke-width="5" />
    <path d="M32 24v10l7 5" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" />
    <path d="M25 9h14" stroke="#fff" stroke-width="5" stroke-linecap="round" />
  </svg>
</template>
