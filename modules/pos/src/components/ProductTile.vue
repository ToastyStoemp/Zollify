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
 *
 * Not `content-visibility: auto`: measured on the 600-product till at 6x CPU
 * throttling it cut opening by ~10% but made scrolling the grid four times as
 * janky (tiles laid out as they scroll in, the whole grid re-laid out each
 * time), and it needs a wrapper to keep the count badge from being clipped.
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
</template>

<style scoped src="./styles/tile.css"></style>
