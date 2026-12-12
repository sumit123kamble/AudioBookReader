import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';

import * as pdfjsLib from 'pdfjs-dist';
import './App.css';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

const DB_NAME = 'audiora-reader';
const STORE_NAME = 'documents';

function makeId() {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

/*
 * Split the source text into sentences while preserving their
 * original positions. Those positions let the reader highlight
 * the correct words in the displayed text.
 */
function getSentenceSegments(source) {
  const result = [];
  const regex = /[^.!?。！？]+[.!?。！？]*\s*/g;
  let match;

  while ((match = regex.exec(source)) !== null) {
    const raw = match[0];
    const leadingWhitespace = raw.length - raw.trimStart().length;
    const sentence = raw.trim();

    if (!sentence) continue;

    const start = match.index + leadingWhitespace;

    result.push({
      text: sentence,
      start,
      end: start + sentence.length,
    });
  }

  return result;
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);

    request.onupgradeneeded = () => {
      const db = request.result;

      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, {
          keyPath: 'id',
        });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function getAllDocuments() {
  const db = await openDatabase();

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readonly');
    const request = transaction.objectStore(STORE_NAME).getAll();

    request.onsuccess = () => {
      resolve(
        request.result.sort(
          (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)
        )
      );
    };

    request.onerror = () => reject(request.error);
    transaction.oncomplete = () => db.close();
    transaction.onerror = () => {
      db.close();
      reject(transaction.error);
    };
  });
}

async function saveDocument(document) {
  const db = await openDatabase();

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');

    transaction.objectStore(STORE_NAME).put(document);

    transaction.oncomplete = () => {
      db.close();
      resolve();
    };

    transaction.onerror = () => {
      db.close();
      reject(transaction.error);
    };

    transaction.onabort = () => {
      db.close();
      reject(transaction.error);
    };
  });
}

async function deleteDocument(id) {
  const db = await openDatabase();

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');

    transaction.objectStore(STORE_NAME).delete(id);

    transaction.oncomplete = () => {
      db.close();
      resolve();
    };

    transaction.onerror = () => {
      db.close();
      reject(transaction.error);
    };
  });
}

async function clearAllDocuments() {
  const db = await openDatabase();

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).clear();

    transaction.oncomplete = () => {
      db.close();
      resolve();
    };

    transaction.onerror = () => {
      db.close();
      reject(transaction.error);
    };

    transaction.onabort = () => {
      db.close();
      reject(transaction.error);
    };
  });
}

function formatDate(timestamp) {
  if (!timestamp) return 'Recently saved';

  return new Date(timestamp).toLocaleString([], {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function getProgress(index, total) {
  if (!total) return 0;
  return Math.min(100, Math.round(((index + 1) / total) * 100));
}
// A page with fewer characters than this is treated as "scanned" and sent to OCR.
const MIN_TEXT_CHARS_PER_PAGE = 25;

/*
 * Render one PDF page onto an off-screen canvas, then run OCR on it.
 */
async function ocrPdfPage(page, ocrWorker) {
  const viewport = page.getViewport({ scale: 2 }); // 2x gives OCR sharper text
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');

  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);

  await page.render({ canvas, canvasContext: context, viewport }).promise;

  const result = await ocrWorker.recognize(canvas);

  // Release the canvas memory right away (matters for long PDFs).
  canvas.width = 0;
  canvas.height = 0;

  return result.data.text.trim();
}

function App() {
  const [title, setTitle] = useState('Untitled document');
  const [text, setText] = useState('');
  const [documents, setDocuments] = useState([]);
  const [currentId, setCurrentId] = useState(makeId());

  const [voices, setVoices] = useState([]);
  const [voiceName, setVoiceName] = useState('');
  const [ttsEngine, setTtsEngine] = useState('browser');
  const [kokoroVoice, setKokoroVoice] = useState('af_heart');
  const [kokoroLoading, setKokoroLoading] = useState(false);
  const [kokoroProgress, setKokoroProgress] = useState('');
  const [audioUrl, setAudioUrl] = useState('');
  const [isGeneratingDownload, setIsGeneratingDownload] = useState(false);
  const [generationProgress, setGenerationProgress] = useState(0);
  const [generationStatus, setGenerationStatus] = useState('');
  const [rate, setRate] = useState(1);
  const [pitch, setPitch] = useState(1);
  const [volume, setVolume] = useState(1);

  const [sentenceIndex, setSentenceIndex] = useState(0);
  const [activeWord, setActiveWord] = useState(null);
  const [speaking, setSpeaking] = useState(false);
  const [paused, setPaused] = useState(false);

  const [status, setStatus] = useState('Ready to read');
  const [error, setError] = useState('');
  const [isClearingHistory, setIsClearingHistory] = useState(false);
  const [isImportingPdf, setIsImportingPdf] = useState(false);
  const [isImportingImage, setIsImportingImage] = useState(false);
  const [imageImportProgress, setImageImportProgress] = useState(0);
  const [imageImportStatus, setImageImportStatus] = useState('');

  const pdfInputRef = useRef(null);
  const imageInputRef = useRef(null);
  const textRef = useRef(null);
  const activeSentenceRef = useRef(null);

  const runIdRef = useRef(0);
  const speakingRef = useRef(false);
  const pausedRef = useRef(false);
  const timerRef = useRef(null);
  const settingsRef = useRef({});
  const sentenceIndexRef = useRef(0);
  const currentIdRef = useRef(currentId);
  const kokoroTtsRef = useRef(null);
  const kokoroLoadingRef = useRef(null);
  const kokoroAudioRef = useRef(null);
  const kokoroUrlRef = useRef(null);
  const generationWorkerRef = useRef(null);
  const downloadUrlRef = useRef(null);

  const sentences = getSentenceSegments(text);
  const wordCount = text.trim()
    ? text.trim().split(/\s+/).length
    : 0;

  const characterCount = text.length;
  const progress = getProgress(sentenceIndex, sentences.length);

  const clearGeneratedAudio = useCallback(() => {
    generationWorkerRef.current?.terminate();
    generationWorkerRef.current = null;
    setIsGeneratingDownload(false);

    if (downloadUrlRef.current) {
      URL.revokeObjectURL(downloadUrlRef.current);
      downloadUrlRef.current = null;
    }

    setAudioUrl('');
    setGenerationProgress(0);
    setGenerationStatus('');
  }, []);

  const isHistoryPage =
    new URLSearchParams(window.location.search).get('view') === 'history';

  const requestedDocumentId =
    new URLSearchParams(window.location.search).get('doc');

  useEffect(() => {
    settingsRef.current = {
      voiceName,
      rate,
      pitch,
      volume,
    };
  }, [voiceName, rate, pitch, volume]);

  useEffect(() => {
    sentenceIndexRef.current = sentenceIndex;
  }, [sentenceIndex]);

  useEffect(() => {
    currentIdRef.current = currentId;
  }, [currentId]);

  const refreshDocuments = useCallback(async () => {
    try {
      const savedDocuments = await getAllDocuments();
      setDocuments(savedDocuments);
    } catch (err) {
      console.error('Could not load saved documents:', err);
    }
  }, []);

  useEffect(() => {
    refreshDocuments();

    if (!('speechSynthesis' in window)) {
      setError(
        'Speech synthesis is not supported by this browser. Try a recent version of Chrome or Edge.'
      );
      return;
    }

    const loadVoices = () => {
      const availableVoices = window.speechSynthesis.getVoices();

      setVoices(availableVoices);

      if (availableVoices.length > 0) {
        setVoiceName((previous) => {
          if (
            previous &&
            availableVoices.some((voice) => voice.name === previous)
          ) {
            return previous;
          }

          const preferredVoice = availableVoices.find(
            (voice) => voice.lang?.toLowerCase().startsWith('en')
          );

          return (preferredVoice || availableVoices[0]).name;
        });
      }
    };

    loadVoices();
    window.speechSynthesis.addEventListener?.(
      'voiceschanged',
      loadVoices
    );

    // Compatibility with browsers that expose the event as a property.
    window.speechSynthesis.onvoiceschanged = loadVoices;

    return () => {
      window.speechSynthesis.removeEventListener?.(
        'voiceschanged',
        loadVoices
      );

      window.speechSynthesis.onvoiceschanged = null;
    };
  }, [refreshDocuments]);

  /*
   * Open a saved document when ?doc=<id> is present.
   */
  useEffect(() => {
    if (!requestedDocumentId) return;

    let cancelled = false;

    async function loadDocument() {
      try {
        const savedDocuments = await getAllDocuments();

        if (cancelled) return;

        setDocuments(savedDocuments);

        const document = savedDocuments.find(
          (item) => item.id === requestedDocumentId
        );

        if (!document) {
          setError('That saved document could not be found.');
          return;
        }

        stopSpeech();
        clearGeneratedAudio();

        setTitle(document.title || 'Untitled document');
        setText(document.text || '');
        setCurrentId(document.id);
        setSentenceIndex(document.progress || 0);
        setActiveWord(null);
        setStatus('Document loaded');
        setError('');
      } catch (err) {
        if (!cancelled) {
          setError('Could not open the saved document.');
        }
      }
    }

    loadDocument();

    return () => {
      cancelled = true;
    };

    // Loading should happen when the URL document ID changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedDocumentId, clearGeneratedAudio]);

  /*
   * Autosave the current document to IndexedDB.
   */
  useEffect(() => {
    if (isHistoryPage) return;

    const timeout = window.setTimeout(async () => {
      try {
        await saveDocument({
          id: currentId,
          title: title.trim() || 'Untitled document',
          text,
          progress: sentenceIndex,
          updatedAt: Date.now(),
        });

        await refreshDocuments();
      } catch (err) {
        console.error('Could not save document:', err);
      }
    }, 800);

    return () => window.clearTimeout(timeout);
  }, [
    currentId,
    title,
    text,
    sentenceIndex,
    isHistoryPage,
    requestedDocumentId,
    refreshDocuments,
  ]);

  /*
   * Keep the active sentence visible as speech advances.
   */
  useEffect(() => {
    if (!speaking && !paused) return;

    activeSentenceRef.current?.scrollIntoView({
      behavior: 'smooth',
      block: 'center',
    });
  }, [sentenceIndex, speaking, paused]);

  const stopSpeech = useCallback(() => {
    runIdRef.current += 1;

    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    if (kokoroAudioRef.current) {
      kokoroAudioRef.current.pause();
      kokoroAudioRef.current.src = '';
      kokoroAudioRef.current = null;
    }

    if (kokoroUrlRef.current) {
      URL.revokeObjectURL(kokoroUrlRef.current);
      kokoroUrlRef.current = null;
    }

    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }

    speakingRef.current = false;
    pausedRef.current = false;

    setSpeaking(false);
    setPaused(false);
    setActiveWord(null);
  }, []);

  useEffect(() => {
    return () => {
      runIdRef.current += 1;

      if (timerRef.current) {
        window.clearTimeout(timerRef.current);
      }

      if (kokoroAudioRef.current) {
        kokoroAudioRef.current.pause();
      }

      if (kokoroUrlRef.current) {
        URL.revokeObjectURL(kokoroUrlRef.current);
      }

      generationWorkerRef.current?.terminate();

      if (downloadUrlRef.current) {
        URL.revokeObjectURL(downloadUrlRef.current);
      }

      if ('speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  const loadKokoro = useCallback(async () => {
    if (kokoroTtsRef.current) return kokoroTtsRef.current;
    if (kokoroLoadingRef.current) return kokoroLoadingRef.current;

    setKokoroLoading(true);
    setKokoroProgress('Loading Kokoro model…');

    kokoroLoadingRef.current = (async () => {
      const { KokoroTTS } = await import('kokoro-js');
      const supportsWebGpu =
        'navigator' in globalThis &&
        'gpu' in navigator;

      const loadOptions = (device) => ({
        dtype: device === 'webgpu' ? 'fp32' : 'q4',
        device,
        progress_callback: (progress) => {
          if (!progress || typeof progress !== 'object') return;

          const percent =
            typeof progress.progress === 'number'
              ? ` (${Math.round(progress.progress)}%)`
              : '';
          setKokoroProgress(
            `${progress.status || 'Loading Kokoro model'}${percent}`
          );
        },
      });

      if (supportsWebGpu) {
        try {
          const adapter = await navigator.gpu.requestAdapter();
          if (adapter) {
            return await KokoroTTS.from_pretrained(
              'onnx-community/Kokoro-82M-v1.0-ONNX',
              loadOptions('webgpu')
            );
          }
        } catch (err) {
          console.warn(
            'Kokoro WebGPU initialization failed; falling back to WASM.',
            err
          );
        }
      }

      setKokoroProgress('Loading Kokoro model with WASM…');
      return KokoroTTS.from_pretrained(
        'onnx-community/Kokoro-82M-v1.0-ONNX',
        loadOptions('wasm')
      );
    })();

    try {
      const tts = await kokoroLoadingRef.current;
      setKokoroProgress('Preparing Kokoro voice…');
      await tts.generate('Ready.', {
        voice: 'af_heart',
        speed: 1,
      });
      kokoroTtsRef.current = tts;
      setKokoroProgress('');
      return tts;
    } finally {
      kokoroLoadingRef.current = null;
      setKokoroLoading(false);
    }
  }, []);

  /*
   * Speak from a sentence and character offset.
   *
   * The first sentence can start at a selected word. Subsequent
   * sentences are read normally from their beginning.
   */
  const speakFrom = useCallback(
    (startIndex, startOffset = 0) => {
      if (ttsEngine === 'browser' && !('speechSynthesis' in window)) {
        setError('Speech synthesis is not available in this browser.');
        return;
      }

      if (!sentences.length) {
        setError('Add some text before starting playback.');
        return;
      }

      const safeStart = Math.max(
        0,
        Math.min(startIndex, sentences.length - 1)
      );

      stopSpeech();

      const runId = runIdRef.current;
      const sentenceSnapshot = sentences;
      const settings = settingsRef.current;

      speakingRef.current = true;
      pausedRef.current = false;

      setSpeaking(true);
      setPaused(false);
      setError('');
      setSentenceIndex(safeStart);
      setActiveWord(null);
      setStatus('Reading');

      if (ttsEngine === 'kokoro') {
        const speakKokoroNext = async (index, offset = 0) => {
          if (runId !== runIdRef.current) return;

          if (index >= sentenceSnapshot.length) {
            speakingRef.current = false;
            pausedRef.current = false;
            setSpeaking(false);
            setPaused(false);
            setActiveWord(null);
            setStatus('Finished reading');
            setSentenceIndex(Math.max(0, sentenceSnapshot.length - 1));
            return;
          }

          const segment = sentenceSnapshot[index];
          const safeOffset = Math.max(0, Math.min(offset, segment.text.length));
          const spokenText = segment.text.slice(safeOffset);

          if (!spokenText.trim()) {
            await speakKokoroNext(index + 1, 0);
            return;
          }

          setSentenceIndex(index);
          setActiveWord(null);
          setStatus(kokoroLoadingRef.current ? 'Loading Kokoro model…' : 'Reading');

          try {
            const tts = await loadKokoro();
            if (runId !== runIdRef.current) return;

            setStatus('Reading');
            let chunkSearchOffset = 0;
            let playedChunk = false;

            for await (const chunk of tts.stream(spokenText, {
              voice: kokoroVoice,
              speed: Number(settings.rate) || 1,
            })) {
              if (runId !== runIdRef.current) break;

              const chunkText = typeof chunk.text === 'string'
                ? chunk.text
                : '';
              const localChunkOffset = chunkText
                ? spokenText.indexOf(chunkText, chunkSearchOffset)
                : -1;
              const resolvedChunkOffset =
                localChunkOffset >= 0 ? localChunkOffset : chunkSearchOffset;
              if (localChunkOffset >= 0) {
                chunkSearchOffset = localChunkOffset + chunkText.length;
              }

              const url = URL.createObjectURL(chunk.audio.toBlob());
              kokoroUrlRef.current = url;

              const audio = new Audio(url);
              kokoroAudioRef.current = audio;
              audio.volume = Number(settings.volume) || 0;
              playedChunk = true;

              const updateWordHighlight = () => {
                if (runId !== runIdRef.current) return;

                const duration = audio.duration;
                if (!Number.isFinite(duration) || duration <= 0) return;

                const ratio = Math.max(0, Math.min(1, audio.currentTime / duration));
                const chunkMatches = [...chunkText.matchAll(/\S+/g)];
                if (!chunkMatches.length) return;

                const matchIndex = Math.min(
                  chunkMatches.length - 1,
                  Math.floor(ratio * chunkMatches.length)
                );
                const match = chunkMatches[matchIndex];
                const wordStart = safeOffset + resolvedChunkOffset + match.index;
                const wordEnd = wordStart + match[0].length;

                setActiveWord({
                  sentenceIndex: index,
                  start: wordStart,
                  end: wordEnd,
                });
              };

              audio.ontimeupdate = updateWordHighlight;

              await new Promise((resolve) => {
                audio.onended = () => resolve();
                audio.onerror = () => resolve();
                audio.play().catch(() => resolve());
              });

              if (runId !== runIdRef.current) return;

              if (kokoroUrlRef.current === url) {
                URL.revokeObjectURL(url);
                kokoroUrlRef.current = null;
              }
              kokoroAudioRef.current = null;
            }

            if (runId !== runIdRef.current) return;
            if (playedChunk) {
              setActiveWord(null);
              setSentenceIndex(index + 1);
              await speakKokoroNext(index + 1, 0);
            } else {
              setActiveWord(null);
              setSentenceIndex(index + 1);
              await speakKokoroNext(index + 1, 0);
            }
          } catch (err) {
            if (runId !== runIdRef.current) return;
            console.error('Kokoro playback failed:', err);
            speakingRef.current = false;
            pausedRef.current = false;
            setSpeaking(false);
            setPaused(false);
            setActiveWord(null);
            setStatus('Playback error');
            setError('Kokoro could not load or generate speech.');
          }
        };

        speakKokoroNext(safeStart, startOffset);
        return;
      }

      const speakNext = (index, offset = 0) => {
        if (runId !== runIdRef.current) return;

        if (index >= sentenceSnapshot.length) {
          speakingRef.current = false;
          pausedRef.current = false;

          setSpeaking(false);
          setPaused(false);
          setActiveWord(null);
          setStatus('Finished reading');
          setSentenceIndex(Math.max(0, sentenceSnapshot.length - 1));

          return;
        }

        const segment = sentenceSnapshot[index];
        const safeOffset = Math.max(
          0,
          Math.min(offset, segment.text.length)
        );

        const spokenText = segment.text.slice(safeOffset);

        if (!spokenText.trim()) {
          speakNext(index + 1, 0);
          return;
        }

        setSentenceIndex(index);
        setActiveWord(null);

        const utterance = new SpeechSynthesisUtterance(spokenText);

        const selectedVoice = voices.find(
          (voice) => voice.name === settings.voiceName
        );

        if (selectedVoice) {
          utterance.voice = selectedVoice;
        }

        utterance.rate = Number(settings.rate) || 1;
        utterance.pitch = Number(settings.pitch) || 1;
        utterance.volume = Number(settings.volume) || 0;

        /*
         * The event character index is relative to spokenText,
         * so add safeOffset to locate the word in the full sentence.
         */
        utterance.onboundary = (event) => {
          if (runId !== runIdRef.current) return;
          if (event.name !== 'word') return;

          const wordStart = safeOffset + event.charIndex;

          let wordEnd;

          if (event.charLength > 0) {
            wordEnd = wordStart + event.charLength;
          } else {
            const rest = segment.text.slice(wordStart);
            const match = rest.match(/^\S+/);
            wordEnd = wordStart + (match?.[0].length || 1);
          }

          setActiveWord({
            sentenceIndex: index,
            start: wordStart,
            end: wordEnd,
          });
        };

        utterance.onend = () => {
          if (runId !== runIdRef.current) return;

          setActiveWord(null);
          setSentenceIndex(index + 1);

          speakNext(index + 1, 0);
        };

        utterance.onerror = (event) => {
          if (runId !== runIdRef.current) return;

          if (
            event.error === 'canceled' ||
            event.error === 'interrupted'
          ) {
            return;
          }

          speakingRef.current = false;
          pausedRef.current = false;

          setSpeaking(false);
          setPaused(false);
          setActiveWord(null);
          setStatus('Playback error');
          setError(`Speech playback failed: ${event.error || 'unknown error'}`);
        };

        window.speechSynthesis.speak(utterance);
      };

      speakNext(safeStart, startOffset);
    },
    [sentences, voices, stopSpeech, ttsEngine, kokoroVoice, loadKokoro]
  );

  /*
   * Read from the selected text in the editor. If a word or range
   * is selected, start at the beginning of that word.
   * Otherwise, use the cursor position.
   */
  const handlePlay = () => {
    if (ttsEngine === 'kokoro') {
      if (pausedRef.current && kokoroAudioRef.current) {
        kokoroAudioRef.current.play();
        pausedRef.current = false;
        setPaused(false);
        setStatus('Reading');
        return;
      }

      if (speakingRef.current && kokoroAudioRef.current) {
        kokoroAudioRef.current.pause();
        pausedRef.current = true;
        setPaused(true);
        setStatus('Paused');
        return;
      }
    }

    if (!('speechSynthesis' in window)) {
      if (ttsEngine === 'kokoro') {
        // Kokoro runs independently of the browser Speech Synthesis API.
      } else {
      setError('Speech synthesis is not supported in this browser.');
      return;
      }
    }

    if (ttsEngine === 'browser' && pausedRef.current) {
      window.speechSynthesis.resume();

      pausedRef.current = false;
      setPaused(false);
      setStatus('Reading');

      return;
    }

    if (ttsEngine === 'browser' && speakingRef.current) {
      window.speechSynthesis.pause();

      pausedRef.current = true;
      setPaused(true);
      setStatus('Paused');

      return;
    }

    if (!sentences.length) {
      setError('Add some text before starting playback.');
      return;
    }

    const editor = textRef.current;

    if (editor) {
      const selectionStart = Math.min(
        editor.selectionStart,
        editor.selectionEnd
      );

      const segmentIndex = sentences.findIndex(
        (segment) =>
          selectionStart >= segment.start &&
          selectionStart <= segment.end
      );

      if (segmentIndex !== -1) {
        const segment = sentences[segmentIndex];
        let offset = Math.max(0, selectionStart - segment.start);

        // Skip leading whitespace so playback starts on the word.
        while (
          offset < segment.text.length &&
          /\s/.test(segment.text[offset])
        ) {
          offset += 1;
        }

        // If the cursor is in the middle of a word, rewind to its start.
        while (
          offset > 0 &&
          !/\s/.test(segment.text[offset - 1])
        ) {
          offset -= 1;
        }

        speakFrom(segmentIndex, offset);
        return;
      }
    }

    const fallbackIndex = Math.min(
      sentenceIndex,
      Math.max(0, sentences.length - 1)
    );

    speakFrom(fallbackIndex, 0);
  };

  const handleGenerateDownload = () => {
    if (!text.trim()) {
      setError('Add some text before generating an audiobook.');
      return;
    }

    clearGeneratedAudio();
    setError('');
    setIsGeneratingDownload(true);
    setGenerationStatus('Starting audio generation…');

    generationWorkerRef.current?.terminate();
    const worker = new Worker(new URL('./ttsWorker.js', import.meta.url), {
      type: 'module',
    });
    generationWorkerRef.current = worker;

    worker.onmessage = (event) => {
      const message = event.data;

      if (message.type === 'status') {
        setGenerationStatus(message.message || 'Preparing Kokoro…');
        if (typeof message.progress === 'number') {
          setGenerationProgress(Math.min(99, Math.round(message.progress)));
        }
        return;
      }

      if (message.type === 'progress') {
        setGenerationProgress(message.progress);
        setGenerationStatus(message.message);
        return;
      }

      if (message.type === 'complete') {
        const url = URL.createObjectURL(
          new Blob([message.wav], { type: 'audio/wav' })
        );
        downloadUrlRef.current = url;
        setAudioUrl(url);
        setGenerationProgress(100);
        setGenerationStatus('Audiobook ready');
        setIsGeneratingDownload(false);
        worker.terminate();
        generationWorkerRef.current = null;
        return;
      }

      if (message.type === 'error') {
        setError(message.message || 'Could not generate the audiobook.');
        setIsGeneratingDownload(false);
        setGenerationStatus('');
        worker.terminate();
        generationWorkerRef.current = null;
      }
    };

    worker.onerror = (event) => {
      console.error('Audiobook worker failed:', event.message);
      setError('Audiobook generation failed. Please try again.');
      setIsGeneratingDownload(false);
      setGenerationStatus('');
      worker.terminate();
      generationWorkerRef.current = null;
    };

    worker.postMessage({
      text,
      voice: kokoroVoice,
      speed: Number(rate) || 1,
    });
  };

  const handleStop = () => {
    stopSpeech();
    setStatus('Stopped');
  };

  const handlePrevious = () => {
    if (!sentences.length) return;

    const target = Math.max(0, sentenceIndex - 1);
    speakFrom(target, 0);
  };

  const handleNext = () => {
    if (!sentences.length) return;

    const target = Math.min(
      sentences.length - 1,
      sentenceIndex + 1
    );

    speakFrom(target, 0);
  };

  const handleNewDocument = () => {
    stopSpeech();
    clearGeneratedAudio();

    const newId = makeId();

    setCurrentId(newId);
    setTitle('Untitled document');
    setText('');
    setSentenceIndex(0);
    setActiveWord(null);
    setStatus('Ready to read');
    setError('');

    window.history.pushState({}, '', window.location.pathname);
  };

  const handleOpenDocument = (document) => {
    stopSpeech();
    clearGeneratedAudio();

    setCurrentId(document.id);
    setTitle(document.title || 'Untitled document');
    setText(document.text || '');
    setSentenceIndex(document.progress || 0);
    setActiveWord(null);
    setStatus('Document loaded');
    setError('');

    window.history.pushState(
      {},
      '',
      `${window.location.pathname}?doc=${encodeURIComponent(document.id)}`
    );

    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleDeleteDocument = async (id) => {
    if (isClearingHistory) return;
    if (!window.confirm('Delete this saved document?')) return;

    try {
      if (id === currentId) {
        stopSpeech();
        clearGeneratedAudio();
      }

      await deleteDocument(id);
      await refreshDocuments();

      if (id === currentId) {
        const newId = makeId();
        setCurrentId(newId);
        setTitle('Untitled document');
        setText('');
        setSentenceIndex(0);
        setActiveWord(null);

        window.history.pushState({}, '', window.location.pathname);
      }
    } catch (err) {
      setError('Could not delete the saved document.');
    }
  };

  const handleClearHistory = async () => {
    if (!documents.length || isClearingHistory) return;

    const confirmed = window.confirm(
      `Delete all ${documents.length} saved documents? This cannot be undone.`
    );
    if (!confirmed) return;

    setIsClearingHistory(true);
    setError('');

    try {
      await clearAllDocuments();
      setDocuments([]);
    } catch (err) {
      console.error('Could not clear saved documents:', err);
      setError('Could not clear the saved documents. Please try again.');
    } finally {
      setIsClearingHistory(false);
    }
  };

  const handleImportPdf = async (event) => {
  const file = event.target.files?.[0];
  event.target.value = '';

  if (!file) return;

  if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
    setError('Please choose a PDF file.');
    return;
  }

  setIsImportingPdf(true);
  setImageImportProgress(0);
  setImageImportStatus('Reading PDF…');
  setError('');

  let ocrWorker = null;
  let pdf = null;

  try {
    const buffer = await file.arrayBuffer();
    pdf = await pdfjsLib.getDocument({
      data: new Uint8Array(buffer),
    }).promise;

    const pages = [];
    let ocrPageCount = 0;

    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      setImageImportStatus(`Reading page ${pageNumber} of ${pdf.numPages}…`);
      setImageImportProgress(Math.round(((pageNumber - 1) / pdf.numPages) * 100));

      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();

      let pageText = content.items
        .map((item) => ('str' in item ? item.str : ''))
        .join(' ')
        .replace(/[ \t]+/g, ' ')
        .trim();

      // Little or no embedded text means a scanned page, so fall back to OCR.
      if (pageText.length < MIN_TEXT_CHARS_PER_PAGE) {
        if (!ocrWorker) {
          setImageImportStatus('Loading OCR engine…');
          const { createWorker } = await import('tesseract.js');
          ocrWorker = await createWorker('eng');
        }

        setImageImportStatus(
          `Scanned page detected. Running OCR on page ${pageNumber} of ${pdf.numPages}…`
        );

        const ocrText = await ocrPdfPage(page, ocrWorker);
        if (ocrText) {
          pageText = ocrText;
          ocrPageCount += 1;
        }
      }

      page.cleanup();

      if (pageText) {
        pages.push(pageText);
      }
    }

    const extractedText = pages.join('\n\n');

    if (!extractedText.trim()) {
      setError('No text could be found in this PDF, even with OCR.');
      return;
    }

    stopSpeech();
    clearGeneratedAudio();

    setText(extractedText);
    setTitle(file.name.replace(/\.pdf$/i, '') || 'Imported PDF');
    setCurrentId(makeId());
    setSentenceIndex(0);
    setActiveWord(null);
    setStatus(
      ocrPageCount > 0
        ? `PDF imported (${ocrPageCount} page${ocrPageCount === 1 ? '' : 's'} read with OCR)`
        : 'PDF imported'
    );

    window.history.pushState({}, '', window.location.pathname);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) {
    console.error('PDF import failed:', err);
    setError('Could not read this PDF. Please check that the file is valid.');
  } finally {
    if (ocrWorker) {
      await ocrWorker.terminate();
    }
    if (pdf) {
      pdf.destroy();
    }
    setIsImportingPdf(false);
    setImageImportStatus('');
    setImageImportProgress(0);
  }
};

  const handleImportImages = async (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = '';

    if (!files.length) return;

    if (
      files.some(
        (file) =>
          !file.type.startsWith('image/') &&
          !/\.(avif|bmp|gif|jpe?g|png|tiff?|webp)$/i.test(file.name)
      )
    ) {
      setError('Please choose image files.');
      return;
    }

    setIsImportingImage(true);
    setImageImportProgress(0);
    setImageImportStatus('Loading OCR engine…');
    setError('');

    let worker;
    let currentImageIndex = 0;

    try {
      const { createWorker } = await import('tesseract.js');
      worker = await createWorker('eng', 1, {
        logger: (message) => {
          if (typeof message.progress === 'number') {
            const overallProgress =
              ((currentImageIndex + message.progress) / files.length) * 100;
            setImageImportProgress(Math.round(overallProgress));
          }

          setImageImportStatus(
            `Image ${currentImageIndex + 1} of ${files.length}: ${message.status || 'Recognizing text…'}`
          );
        },
      });

      const extractedTexts = [];

      for (let index = 0; index < files.length; index += 1) {
        currentImageIndex = index;
        setImageImportStatus(`Recognizing image ${index + 1} of ${files.length}…`);
        const result = await worker.recognize(files[index]);
        const recognizedText = result.data.text.trim();

        if (recognizedText) {
          extractedTexts.push(recognizedText);
        }

        setImageImportProgress(
          Math.round(((index + 1) / files.length) * 100)
        );
      }

      const extractedText = extractedTexts.join('\n\n');

      if (!extractedText) {
        setError('No readable text was found in the selected image(s).');
        return;
      }

      stopSpeech();
      clearGeneratedAudio();
      setText(extractedText);
      setTitle(
        files.length === 1
          ? files[0].name.replace(/\.[^.]+$/, '') || 'Imported image'
          : 'Imported images'
      );
      setCurrentId(makeId());
      setSentenceIndex(0);
      setActiveWord(null);
      setStatus('Image text imported');
      window.history.pushState({}, '', window.location.pathname);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      console.error('Image text recognition failed:', err);
      setError('Could not recognize text in the selected image(s).');
    } finally {
      if (worker) {
        await worker.terminate();
      }

      setIsImportingImage(false);
      setImageImportStatus('');
    }
  };

  const handleSentenceClick = (index) => {
    if (index < 0 || index >= sentences.length) return;
    speakFrom(index, 0);
  };

  /*
   * Render the sentence in pieces so only the active spoken word
   * receives the word-highlight class.
   */
  const renderSentenceText = (segment, index) => {
    const word =
      activeWord?.sentenceIndex === index ? activeWord : null;

    if (!word) return segment.text;

    const start = Math.max(0, Math.min(word.start, segment.text.length));
    const end = Math.max(start, Math.min(word.end, segment.text.length));

    if (start === end) return segment.text;

    return (
      <>
        {segment.text.slice(0, start)}
        <span className="read-word">
          {segment.text.slice(start, end)}
        </span>
        {segment.text.slice(end)}
      </>
    );
  };

  if (isHistoryPage) {
    return (
      <div className="app-shell">
        <header className="topbar">
          <div className="brand">
            <span className="brand-mark">♫</span>
            Audiora
          </div>

          <div className="top-actions">
            <button
              className="secondary-button"
              onClick={() => {
                window.location.href = window.location.pathname;
              }}
            >
              ← Back to reader
            </button>

            <button
              className="primary-button"
              onClick={() => {
                window.location.href = window.location.pathname;
              }}
            >
              + New document
            </button>
          </div>
        </header>

        <main className="history-content">
          {error && (
            <div className="error-message" role="alert">
              {error}
            </div>
          )}

          <div className="section-heading">
            <div>
              <p className="eyebrow">YOUR LIBRARY</p>
              <h1>Reading history</h1>
              <p className="muted">
                Your documents are saved locally in this browser.
              </p>
            </div>

            {documents.length > 0 && (
              <button
                className="secondary-button clear-history-button"
                onClick={handleClearHistory}
                disabled={isClearingHistory}
              >
                {isClearingHistory ? 'Clearing history…' : 'Clear all history'}
              </button>
            )}
          </div>

          {documents.length === 0 ? (
            <div className="empty-state">
              <span className="empty-icon">▤</span>
              <h2>No saved documents yet</h2>
              <p>Import a PDF or write some text to start your library.</p>
            </div>
          ) : (
            <div className="history-list">
              {documents.map((document) => {
                const documentSentences = getSentenceSegments(
                  document.text || ''
                );

                const documentProgress = getProgress(
                  document.progress || 0,
                  documentSentences.length
                );

                return (
                  <article className="history-card" key={document.id}>
                    <button
                      className="history-open"
                      onClick={() => handleOpenDocument(document)}
                      disabled={isClearingHistory}
                    >
                      <span className="document-icon">▤</span>

                      <span className="history-details">
                        <strong>
                          {document.title || 'Untitled document'}
                        </strong>

                        <span className="muted">
                          {formatDate(document.updatedAt)} ·{' '}
                          {documentSentences.length} sentences
                        </span>

                        <span className="progress-track">
                          <span
                            style={{ width: `${documentProgress}%` }}
                          />
                        </span>
                      </span>
                    </button>

                    <button
                      className="icon-button delete-button"
                      aria-label={`Delete ${document.title || 'document'}`}
                      title="Delete document"
                      onClick={() => handleDeleteDocument(document.id)}
                      disabled={isClearingHistory}
                    >
                      ×
                    </button>
                  </article>
                );
              })}
            </div>
          )}
        </main>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">♫</span>
          Audiora
        </div>

        <div className="top-actions">
          <span className="save-status">
            <span className="status-dot" />
            Saved locally
          </span>

          <button
            className="secondary-button"
            onClick={() => {
              window.location.href = `${window.location.pathname}?view=history`;
            }}
          >
            ▤ History
          </button>

          <button className="primary-button" onClick={handleNewDocument}>
            + New document
          </button>
        </div>
      </header>

      <main>
        <section className="welcome">
          <div>
            <p className="eyebrow">YOUR PERSONAL READING SPACE</p>
            <h1>Listen to your words.</h1>
            <p className="muted">
              Turn documents into a listening experience, at your pace.
            </p>
          </div>

          <div className="welcome-icon">♫</div>
        </section>

        {error && (
          <div className="error-message" role="alert">
            {error}
          </div>
        )}

        <div className="workspace">
          <section className="panel">
            <div className="panel-heading">
              <div>
                <p className="eyebrow">YOUR DOCUMENT</p>
                <h2>Reading workspace</h2>
              </div>

              <span className="word-count">
                {wordCount.toLocaleString()} words
              </span>
            </div>

            <label className="field-label" htmlFor="document-title">
              Document title
            </label>

            <input
              id="document-title"
              className="title-input"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="Give your document a title"
            />

            <div className="pdf-upload-row">
              <label className="field-label" htmlFor="reading-text">
                Document text
              </label>

              <div className="import-buttons">
                <button
                  className="secondary-button"
                  onClick={() => pdfInputRef.current?.click()}
                  disabled={isImportingPdf || isImportingImage}
                >
                  {isImportingPdf ? 'Importing PDF…' : '↑ Import PDF'}
                </button>

                <button
                  className="secondary-button"
                  onClick={() => imageInputRef.current?.click()}
                  disabled={isImportingPdf || isImportingImage}
                >
                  {isImportingImage ? 'Recognizing image…' : '▧ Import image'}
                </button>
              </div>

              <input
                ref={pdfInputRef}
                type="file"
                accept=".pdf,application/pdf"
                hidden
                onChange={handleImportPdf}
              />

              <input
                ref={imageInputRef}
                type="file"
                accept="image/*"
                multiple
                hidden
                onChange={handleImportImages}
              />
            </div>

            {(isImportingImage || isImportingPdf) && (
              <div className="image-import-progress" role="status" aria-live="polite">
                <span>{imageImportStatus}</span>
                <div
                  className="progress-track"
                  role="progressbar"
                  aria-label="Image text recognition progress"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={imageImportProgress}
                >
                  <span style={{ width: `${imageImportProgress}%` }} />
                </div>
                <span className="help-text">
                  English OCR runs in your browser. The language model downloads the first time.
                </span>
              </div>
            )}

            <textarea
              id="reading-text"
              ref={textRef}
              className="reading-text"
              value={text}
              onChange={(event) => {
                clearGeneratedAudio();
                setText(event.target.value);
                setSentenceIndex(0);
                setActiveWord(null);
              }}
              placeholder="Paste or type your text here, or import a text-based PDF. Select a word and press Play to start reading from that point."
              spellCheck="false"
            />

            <div className="editor-footer">
              <span className="muted">
                {characterCount.toLocaleString()} characters
              </span>

              <button
                className="text-button"
                onClick={() => {
                  stopSpeech();
                  clearGeneratedAudio();
                  setText('');
                  setSentenceIndex(0);
                  setActiveWord(null);
                  setStatus('Ready to read');
                }}
                disabled={!text}
              >
                Clear text
              </button>
            </div>

            <section className="playback-card">
              <div className="playback-title">
                <div className="play-symbol">♫</div>

                <div>
                  <strong>
                    {speaking
                      ? paused
                        ? 'Playback paused'
                        : 'Now playing'
                      : status}
                  </strong>

                  <p className="muted">
                    {sentences.length
                      ? `Sentence ${Math.min(
                          sentenceIndex + 1,
                          sentences.length
                        )} of ${sentences.length}`
                      : 'Your reading session will appear here'}
                  </p>
                </div>
              </div>

              <div className="progress-track playback-progress">
                <span style={{ width: `${progress}%` }} />
              </div>

              <div className="player-controls">
                <button
                  className="icon-button"
                  onClick={handlePrevious}
                  disabled={!sentences.length}
                  aria-label="Previous sentence"
                  title="Previous sentence"
                >
                  «
                </button>

                <button
                  className="play-button"
                  onClick={handlePlay}
                  disabled={!sentences.length}
                  aria-label={
                    paused ? 'Resume reading' : speaking ? 'Pause reading' : 'Start reading'
                  }
                  title={
                    paused ? 'Resume' : speaking ? 'Pause' : 'Play'
                  }
                >
                  {paused ? '▶' : speaking ? 'Ⅱ' : '▶'}
                </button>

                <button
                  className="icon-button"
                  onClick={handleStop}
                  disabled={!speaking && !paused}
                  aria-label="Stop reading"
                  title="Stop"
                >
                  ■
                </button>

                <button
                  className="icon-button"
                  onClick={handleNext}
                  disabled={!sentences.length}
                  aria-label="Next sentence"
                  title="Next sentence"
                >
                  »
                </button>
              </div>

              <p className="player-note">
                Select a word in the editor to start from that word.
                Word highlighting depends on your browser's speech support.
              </p>

              {ttsEngine === 'kokoro' && (
                <div className="audiobook-export">
                  <button
                    className="secondary-button"
                    onClick={handleGenerateDownload}
                    disabled={!text.trim() || isGeneratingDownload}
                  >
                    {isGeneratingDownload
                      ? 'Generating audiobook…'
                      : 'Generate audiobook'}
                  </button>

                  {isGeneratingDownload && (
                    <div className="audiobook-generation" role="status" aria-live="polite">
                      <span>{generationStatus}</span>
                      <div
                        className="progress-track"
                        role="progressbar"
                        aria-label="Audiobook generation progress"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={generationProgress}
                      >
                        <span style={{ width: `${generationProgress}%` }} />
                      </div>
                    </div>
                  )}

                  {audioUrl && (
                    <div className="generated-audio">
                      <audio controls src={audioUrl}>
                        Your browser does not support audio playback.
                      </audio>
                      <a
                        className="secondary-button"
                        href={audioUrl}
                        download={`${title.trim() || 'audiobook'}.wav`}
                      >
                        Download Audio (.wav)
                      </a>
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* Read-along view: the textarea stays editable above. */}
            <section className="read-along">
              <div className="read-along-heading">
                <div>
                  <p className="eyebrow">FOLLOW ALONG</p>
                  <h2>Live reading</h2>
                </div>

                <span className="read-along-status">
                  {speaking ? (paused ? 'Paused' : 'Reading') : 'Preview'}
                </span>
              </div>

              {!text.trim() ? (
                <p className="read-along-empty">
                  Your text will appear here. Start reading to follow along.
                </p>
              ) : (
                <div className="read-along-text">
                  {sentences.map((segment, index) => {
                    const isActive =
                      index === sentenceIndex &&
                      (speaking || paused);

                    return (
                      <span
                        key={`${segment.start}-${index}`}
                        ref={isActive ? activeSentenceRef : null}
                        className={[
                          'read-sentence',
                          isActive ? 'is-active' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        role="button"
                        tabIndex={0}
                        title={`Start reading from sentence ${index + 1}`}
                        onClick={() => handleSentenceClick(index)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            handleSentenceClick(index);
                          }
                        }}
                      >
                        {renderSentenceText(segment, index)}
                        {' '}
                      </span>
                    );
                  })}
                </div>
              )}

              <p className="read-along-hint">
                Tip: click any sentence here to begin reading from it.
              </p>
            </section>
          </section>

          <aside className="panel settings-panel">
            <div className="panel-heading">
              <div>
                <p className="eyebrow">PERSONALIZE</p>
                <h2>Voice settings</h2>
              </div>

              <div className="settings-icon">⚙</div>
            </div>

            <label className="field-label" htmlFor="tts-engine-select">
              Speech engine
            </label>

            <select
              id="tts-engine-select"
              className="select-input"
              value={ttsEngine}
              onChange={(event) => {
                const nextEngine = event.target.value;
                stopSpeech();
                setTtsEngine(nextEngine);
                setStatus('Ready to read');

                if (nextEngine === 'kokoro') {
                  loadKokoro().catch((err) => {
                    console.error('Kokoro model preload failed:', err);
                    setError('Kokoro could not load. Check browser and network support.');
                  });
                }
              }}
            >
              <option value="browser">Browser voices</option>
              <option value="kokoro">Kokoro 82M (local AI voice)</option>
            </select>

            <label className="field-label" htmlFor="voice-select">
              Voice
            </label>

            {ttsEngine === 'kokoro' ? (
              <select
                id="voice-select"
                className="select-input"
                value={kokoroVoice}
                onChange={(event) => {
                  clearGeneratedAudio();
                  setKokoroVoice(event.target.value);
                }}
              >
                <option value="af_heart">af_heart - American English (Heart)</option>
                <option value="af_bella">af_bella - American English (Bella)</option>
                <option value="af_nicole">af_nicole - American English (Nicole)</option>
                <option value="af_sarah">af_sarah - American English (Sarah)</option>
                <option value="af_sky">af_sky - American English (Sky)</option>
                <option value="am_adam">am_adam - American English (Adam)</option>
                <option value="am_michael">am_michael - American English (Michael)</option>
                <option value="am_puck">am_puck - American English (Puck)</option>
                <option value="bf_emma">bf_emma - British English (Emma)</option>
                <option value="bf_isabella">bf_isabella - British English (Isabella)</option>
                <option value="bm_daniel">bm_daniel - British English (Daniel)</option>
                <option value="bm_george">bm_george - British English (George)</option>
              </select>
            ) : (
              <select
                id="voice-select"
                className="select-input"
                value={voiceName}
                onChange={(event) => setVoiceName(event.target.value)}
              >
                {voices.length === 0 && (
                  <option value="">Loading voices…</option>
                )}

                {voices.map((voice) => (
                  <option key={`${voice.name}-${voice.lang}`} value={voice.name}>
                    {voice.name} ({voice.lang})
                  </option>
                ))}
              </select>
            )}

            <p className="help-text">
              {ttsEngine === 'kokoro'
                ? 'Kokoro downloads its model once, then runs locally in this browser.'
                : 'Available voices depend on your browser and operating system.'}
            </p>

            {kokoroLoading && (
              <p className="help-text" role="status">
                {kokoroProgress || 'Loading Kokoro model…'}
              </p>
            )}

            <div className="setting-block">
              <div className="setting-label">
                <label htmlFor="rate-range">Reading speed</label>
                <strong>{Number(rate).toFixed(1)}×</strong>
              </div>

              <input
                id="rate-range"
                type="range"
                min="0.5"
                max="2"
                step="0.1"
                value={rate}
                onChange={(event) => {
                  clearGeneratedAudio();
                  setRate(Number(event.target.value));
                }}
              />

              <div className="range-labels">
                <span>Slow</span>
                <span>Fast</span>
              </div>
            </div>

            <div className="setting-block">
              <div className="setting-label">
                <label htmlFor="pitch-range">Voice pitch</label>
                <strong>{Number(pitch).toFixed(1)}</strong>
              </div>

              <input
                id="pitch-range"
                type="range"
                min="0.5"
                max="2"
                step="0.1"
                value={pitch}
                onChange={(event) => setPitch(Number(event.target.value))}
              />

              <div className="range-labels">
                <span>Low</span>
                <span>High</span>
              </div>
            </div>

            <div className="setting-block">
              <div className="setting-label">
                <label htmlFor="volume-range">Volume</label>
                <strong>{Math.round(volume * 100)}%</strong>
              </div>

              <input
                id="volume-range"
                type="range"
                min="0"
                max="1"
                step="0.1"
                value={volume}
                onChange={(event) => setVolume(Number(event.target.value))}
              />

              <div className="range-labels">
                <span>Quiet</span>
                <span>Loud</span>
              </div>
            </div>

            <button
              className="secondary-button full-width"
              onClick={() => {
                clearGeneratedAudio();
                setRate(1);
                setPitch(1);
                setVolume(1);
              }}
            >
              Reset voice settings
            </button>

            <div className="privacy-note">
              <span>✓</span>
              <div>
                <strong>Your privacy matters</strong>
                <p>
                  Your documents are saved in your browser's local storage
                  database. This reader does not require an account.
                </p>
              </div>
            </div>
          </aside>
        </div>
      </main>

      <footer className="app-footer">
        <span>Audiora · Your personal reading space</span>
        <span>Read at your own pace.</span>
      </footer>
    </div>
  );
}

export default App;