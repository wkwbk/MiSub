import { onBeforeUnmount, watch, type Ref } from 'vue';

let activePopoverCloser: (() => void) | null = null;

export interface UsePopoverGuardOptions {
  isOpen: Ref<boolean>;
  popoverRef: Ref<HTMLElement | null>;
  onClose: () => void;
  onReposition?: () => void;
  exclusive?: boolean;
}

export function usePopoverGuard({
  isOpen,
  popoverRef,
  onClose,
  onReposition,
  exclusive = true,
}: UsePopoverGuardOptions): void {
  let rafId: number | null = null;

  const selfClose = (): void => {
    onClose();
  };

  const handleScroll = (event: Event): void => {
    if (!isOpen.value) return;
    // 下拉面板内部列表滚动不关闭，外部页面或容器一滚动立即关闭
    if (event.target instanceof Node && popoverRef.value?.contains(event.target)) return;
    onClose();
  };

  const handleResize = (): void => {
    if (!isOpen.value || !onReposition) return;
    if (rafId !== null) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      if (isOpen.value) {
        onReposition();
      }
    });
  };

  const detach = (): void => {
    if (activePopoverCloser === selfClose) {
      activePopoverCloser = null;
    }
    window.removeEventListener('scroll', handleScroll, true);
    window.removeEventListener('resize', handleResize);
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  watch(isOpen, (val) => {
    if (val) {
      if (exclusive && activePopoverCloser && activePopoverCloser !== selfClose) {
        activePopoverCloser();
      }
      if (exclusive) {
        activePopoverCloser = selfClose;
      }
      window.addEventListener('scroll', handleScroll, true);
      window.addEventListener('resize', handleResize);
    } else {
      detach();
    }
  });

  onBeforeUnmount(detach);
}
