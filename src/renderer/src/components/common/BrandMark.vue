<script setup lang="ts">
withDefaults(defineProps<{ size?: number }>(), { size: 28 })
</script>

<template>
  <svg
    class="brand-mark"
    :width="size"
    :height="size"
    viewBox="0 0 32 32"
    fill="none"
    aria-hidden="true"
  >
    <path
      d="M3.4 16.2c0-4.6 4.1-8.3 9.2-8.3 3.4 0 6.2 1.7 7.9 4.2 1.2 1.7 2.6 2.7 4.5 2.7.7 0 1.4-.1 2.1-.4-.5 1.5-1.3 2.7-2.7 3.6 1.4.9 2.2 2.1 2.7 3.6-.7-.3-1.4-.4-2.1-.4-1.9 0-3.3 1-4.5 2.7-1.7 2.5-4.5 4.2-7.9 4.2-5.1 0-9.2-3.7-9.2-8.3z"
      stroke="currentColor"
      stroke-width="1.9"
      stroke-linejoin="round"
    />
    <circle cx="11" cy="14.6" r="1.55" fill="var(--accent)" />
  </svg>
</template>

<style scoped>
.brand-mark {
  display: block;
  flex: none;
  color: var(--text-primary);
}
</style>
