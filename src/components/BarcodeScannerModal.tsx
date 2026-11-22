import React, { useEffect, useRef, useState } from 'react';
import { Camera, ScanBarcode, X } from 'lucide-react';
import { inputClass, primaryBtnClass, secondaryBtnClass } from './ui';

interface BarcodeScannerModalProps {
  open: boolean;
  onClose: () => void;
  onDetected: (code: string) => void;
  title?: string;
}

declare global {
  interface Window {
    BarcodeDetector?: new (opts?: { formats?: string[] }) => {
      detect: (source: ImageBitmapSource) => Promise<Array<{ rawValue: string }>>;
    };
  }
}

export function BarcodeScannerModal({
  open,
  onClose,
  onDetected,
  title = 'Scan Barcode, QR Code or IMEI',
}: BarcodeScannerModalProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [manualCode, setManualCode] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [cameraActive, setCameraActive] = useState(false);

  useEffect(() => {
    if (!open) return;
    let active = true;
    let timer: number | null = null;

    async function initCamera() {
      setStatusMsg('');
      const hasDetector = typeof window !== 'undefined' && 'BarcodeDetector' in window;
      if (!navigator.mediaDevices?.getUserMedia) {
        setStatusMsg('Camera API unavailable. Connect a USB barcode scanner or enter the code manually below.');
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' },
          audio: false,
        });
        if (!active) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }
        setCameraActive(true);

        if (!hasDetector || !window.BarcodeDetector) {
          setStatusMsg(
            'Live camera preview is active, but automatic BarcodeDetector is not supported by this browser. Type or USB-scan the code below.'
          );
          return;
        }

        const detector = new window.BarcodeDetector({
          formats: ['code_128', 'code_39', 'ean_13', 'ean_8', 'qr_code', 'upc_a', 'upc_e'],
        });

        const scanLoop = async () => {
          if (!active || !videoRef.current) return;
          try {
            const results = await detector.detect(videoRef.current);
            if (results && results.length > 0 && results[0].rawValue) {
              const found = results[0].rawValue.trim();
              if (found) {
                onDetected(found);
                onClose();
                return;
              }
            }
          } catch {
            // Continue scanning
          }
          timer = window.setTimeout(scanLoop, 350);
        };
        timer = window.setTimeout(scanLoop, 400);
      } catch {
        setStatusMsg('Camera permission denied or unavailable. Enter or USB-scan the SKU/IMEI below.');
      }
    }

    void initCamera();

    return () => {
      active = false;
      if (timer) window.clearTimeout(timer);
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      setCameraActive(false);
    };
  }, [open, onClose, onDetected]);

  if (!open) return null;

  const submitManual = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = manualCode.trim();
    if (!cleaned) return;
    onDetected(cleaned);
    setManualCode('');
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F2421]/50 p-4">
      <div className="bg-white border border-[#E5E0D8] rounded-xl shadow-xl w-full max-w-md overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#E5E0D8] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ScanBarcode className="w-4 h-4 text-[#4A5D44]" />
            <h3 className="font-display text-sm font-semibold text-[#1F2421]">{title}</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close scanner"
            className="p-1 text-[#5C6268] hover:text-[#1F2421] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div className="relative aspect-video rounded-lg overflow-hidden bg-[#1F2421] border border-[#E5E0D8] flex items-center justify-center">
            <video ref={videoRef} playsInline muted className="w-full h-full object-cover" />
            {!cameraActive && (
              <div className="absolute inset-0 flex flex-col items-center justify-center text-[#A8B0AA] gap-2 p-4 text-center">
                <Camera className="w-7 h-7" />
                <p className="text-xs">Camera preview inactive</p>
              </div>
            )}
          </div>

          {statusMsg && <p className="text-xs text-[#5C6268] leading-relaxed">{statusMsg}</p>}

          <form onSubmit={submitManual} className="space-y-3">
            <div>
              <label className="block text-xs font-medium text-[#373D39] mb-1">
                USB Barcode Scanner or Manual Entry
              </label>
              <input
                type="text"
                autoFocus
                value={manualCode}
                onChange={(e) => setManualCode(e.target.value)}
                placeholder="Scan or type SKU / Barcode / IMEI..."
                className={inputClass}
              />
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={onClose} className={secondaryBtnClass}>
                Cancel
              </button>
              <button type="submit" disabled={!manualCode.trim()} className={primaryBtnClass}>
                Use Code
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
