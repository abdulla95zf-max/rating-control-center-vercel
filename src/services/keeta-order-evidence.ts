/**
 * The collector's order card contract (shops[].orderCard = {version:1,source,state}). A blank, failed or unreadable card
 * is saved with a count of 0 that proves nothing, so that count is read as unknown. Positive counts, confirmed and ranked
 * zeros, and reports without the field (all history before the contract) keep their saved value.
 */
const UNPROVEN:ReadonlySet<unknown>=new Set(['BLANK_CARD','FETCH_FAILED','UNKNOWN']);
export function unprovenZero(orders:unknown,card:any){
 return card?.version===1&&UNPROVEN.has(card.state)&&orders!==null&&orders!==undefined&&String(orders).trim()==='0';
}
export function confirmKeetaShops<T>(shops:T[]):T[]{
 return shops.map((shop:any)=>unprovenZero(shop?.business?.shop_valid_order_num,shop?.orderCard)?{...shop,business:{...shop.business,shop_valid_order_num:null}}:shop);
}
