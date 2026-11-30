import { computed } from 'vue';
import { periodSales } from '@zollify/shared';
import { visibleEvents } from './sales-events';
import { recentTransactions } from './transactions';

/**
 * What each catalogue item sold at the last convention, this year and all
 * time - real sales only, reverted ones left out. One pass over the history
 * for the whole catalogue, not one per row. Analytics works out its own when
 * another convention is picked.
 */
export const productSales = computed(() => periodSales(recentTransactions.value, visibleEvents.value));
