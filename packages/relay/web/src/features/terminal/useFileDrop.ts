// Drag-and-drop file uploads onto the terminal surface.
//
// Dropping files routes raster images through the existing image-compression
// paste pipeline (`uploadImage` / `uploadImages`) and all other files through
// `uploadFiles`, pasting every saved workstation path back into the terminal.
// A depth counter absorbs nested child enter/leave pairs so the overlay never
// flickers as the pointer crosses xterm layers.

import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PreparedImagePaste } from '@/features/paste/imagePaste';

export interface UseFileDropOptions {
  isController: boolean;
  warnViewerMode: () => void;
  uploadImage: (file: Blob | File | PreparedImagePaste) => Promise<boolean>;
  uploadImages: (files: (Blob | File)[]) => Promise<boolean>;
  uploadFiles: (files: File[]) => Promise<boolean>;
  resetUploadProgress: () => void;
}

export interface FileDropHandlers {
  onDragEnter: (e: React.DragEvent<HTMLElement>) => void;
  onDragOver: (e: React.DragEvent<HTMLElement>) => void;
  onDragLeave: (e: React.DragEvent<HTMLElement>) => void;
  onDrop: (e: React.DragEvent<HTMLElement>) => void;
}

function hasDraggedFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.types && Array.from(dataTransfer.types).includes('Files')) return true;
  if (dataTransfer.items && Array.from(dataTransfer.items).some((item) => item.kind === 'file')) {
    return true;
  }
  return Boolean(dataTransfer.files && dataTransfer.files.length > 0);
}

function extractDroppedFiles(dataTransfer: DataTransfer | null | undefined): File[] {
  if (!dataTransfer) return [];
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return Array.from(dataTransfer.files);
  }
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    const files: File[] = [];
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    return files;
  }
  return [];
}

/** Raster images compress through the image paste pipeline; SVGs stay raw files. */
function isDropImageFile(file: File): boolean {
  if (file.type === 'image/svg+xml') return false;
  if (file.type.startsWith('image/')) return true;
  return !file.type && /\.(png|jpe?g|webp|gif)$/i.test(file.name);
}

export function useFileDrop({
  isController,
  warnViewerMode,
  uploadImage,
  uploadImages,
  uploadFiles,
  resetUploadProgress,
}: UseFileDropOptions): { isDragging: boolean; handlers: FileDropHandlers } {
  const [isDragging, setIsDragging] = useState(false);
  const dragDepthRef = useRef(0);

  const clearDrag = useCallback(() => {
    dragDepthRef.current = 0;
    setIsDragging(false);
  }, []);

  useEffect(() => {
    window.addEventListener('dragend', clearDrag);
    window.addEventListener('blur', clearDrag);
    return () => {
      window.removeEventListener('dragend', clearDrag);
      window.removeEventListener('blur', clearDrag);
    };
  }, [clearDrag]);

  const onDragEnter = useCallback((e: React.DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setIsDragging(true);
  }, []);

  const onDragOver = useCallback(
    (e: React.DragEvent<HTMLElement>) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        e.dataTransfer.dropEffect = isController ? 'copy' : 'none';
      } catch {
        // Synthetic drag events in tests may expose a read-only DataTransfer.
      }
      if (dragDepthRef.current === 0) {
        dragDepthRef.current = 1;
        setIsDragging(true);
      }
    },
    [isController],
  );

  const onDragLeave = useCallback((e: React.DragEvent<HTMLElement>) => {
    if (dragDepthRef.current <= 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current -= 1;
    if (dragDepthRef.current <= 0) {
      dragDepthRef.current = 0;
      setIsDragging(false);
    }
  }, []);

  const onDrop = useCallback(
    (e: React.DragEvent<HTMLElement>) => {
      const hasFiles = hasDraggedFiles(e.dataTransfer);
      clearDrag();
      if (!hasFiles) return;
      e.preventDefault();
      e.stopPropagation();

      const files = extractDroppedFiles(e.dataTransfer);
      if (files.length === 0) return;
      if (!isController) {
        warnViewerMode();
        return;
      }

      const images: File[] = [];
      const others: File[] = [];
      for (const file of files) {
        if (isDropImageFile(file)) images.push(file);
        else others.push(file);
      }

      void (async () => {
        if (images.length > 0) {
          if (images.length === 1) await uploadImage(images[0]);
          else await uploadImages(images);
          // Clear the completed-linger lock so a mixed drop's remaining files start immediately.
          if (others.length > 0) resetUploadProgress();
        }
        if (others.length > 0) {
          await uploadFiles(others);
        }
      })();
    },
    [
      clearDrag,
      isController,
      warnViewerMode,
      uploadImage,
      uploadImages,
      uploadFiles,
      resetUploadProgress,
    ],
  );

  return {
    isDragging,
    handlers: { onDragEnter, onDragOver, onDragLeave, onDrop },
  };
}
