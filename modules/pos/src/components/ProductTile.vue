<script setup lang="ts">
import type { Product, Variant } from '@zollify/shared';
import { typeColor } from '../search';
import ProductThumb from './ProductThumb.vue';

/**
 * One product on the till - or, with `variant`, one of its variants in the
 * variant picker. Shows the photo, name, SKU, bundle chips, stock and price,
 * and how many are in the cart. A tap asks the till to add it.
 *
 * Everything that changes arrives as a plain value (see lib/till-tiles.ts'
 * tileFigures) and the tile reads nothing else, so it draws again only when
 * one of its own figures changes - not on every change to the cart.
 */
defineProps<{
  product: Product;
  /** Set in the variant picker: the tile is this variant of `product`. */
  variant?: Variant;
  /** Units in the cart. */
  count: number;
  stockText: string;
  stockCls: string;
  /** The "+3 / +5" chips. */
  chips: readonly number[];
  price: string;
  /** Nothing left to sell: faded (a product's tile; a variant's never is). */
  dim: boolean;
  /** Just added by a scan: flash once. */
  added?: boolean;
}>();
const emit = defineEmits<{ add: []; bundle: [qty: number] }>();
</script>

<template>
  <!-- The cell keeps an off-screen tile from being laid out or painted (content-visibility), with room for the count badge and focus ring around it. -->
  <div class="cell">
    <button
      type="button"
      class="tile"
      :aria-label="variant ? variant.name || 'Variant' : product.title || 'Untitled product'"
      :style="variant ? undefined : { borderLeftColor: typeColor(product.type) }"
      :class="variant ? undefined : { dim, added }"
      @click="emit('add')"
    >
      <span v-if="count" class="count">{{ count }}</span>
      <span class="head">
        <!-- A variant shows only its own photo - the product's would misrepresent the variant. -->
        <ProductThumb v-if="variant ? variant.imageId : product.imageId" :image-id="(variant ? variant.imageId : product.imageId)!" :alt="variant ? variant.name : product.title" :size="36" />
        <span class="title">{{ (variant ? variant.name : product.title) || '(untitled)' }}</span>
      </span>
      <small v-if="variant ? variant.sku : product.sku">{{ variant ? variant.sku : product.sku }}</small>
      <span v-if="chips.length" class="bundles">
        <span v-for="q in chips" :key="q" role="button" tabindex="0" class="bundle" @click.stop="emit('bundle', q)" @keydown.enter.stop.prevent="emit('bundle', q)" @keydown.space.stop.prevent="emit('bundle', q)">+{{ q }}</span>
      </span>
      <span class="foot">
        <span :class="stockCls">{{ stockText }}</span>
        <strong>{{ price }}</strong>
      </span>
    </button>
  </div>
</template>

<style scoped src="./styles/tile.css"></style>
<style scoped>
/* Off screen, a tile is skipped until it scrolls near; once drawn, its size is remembered.
   The padding, taken back by the margin so the grid lays out exactly as before, is room for
   what reaches outside the tile - the count badge (.4rem), the focus ring (4px) - which the
   cell would otherwise clip. Whole pixels, so the tile lands on the same device pixels as
   without the cell. The cell itself takes no taps: its edge overlaps the gap to the next tile. */
.cell { display: grid; content-visibility: auto; contain-intrinsic-size: auto 6.6rem; padding: 8px; margin: -8px; pointer-events: none; }
.cell > .tile { min-width: 0; pointer-events: auto; }
</style>
