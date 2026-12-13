"use client";

import React, { useState, useEffect } from 'react';
import { ToastProvider, useToast } from '../components/Toast';
import StepIndicator from '../components/StepIndicator';
import VideoUpload from '../components/VideoUpload';
import FramePreview from '../components/FramePreview';
import KeyframeSelector from '../components/KeyframeSelector';
import DetectionProgress from '../components/DetectionProgress';
import RecognitionResults from '../components/RecognitionResults';
import BlurManager from '../components/BlurManager';
import Timeline from '../components/Timeline';
import VideoPreviewPlayer from '../components/VideoPreviewPlayer';
import ExportPanel from '../components/ExportPanel';
import ManualControl from '../components/ManualControl';
import ImageManualRedaction from '../components/ImageManualRedaction';
import { SkeletonCard, SkeletonGrid } from '../components/SkeletonLoader';
import HistoryView from '../components/HistoryView';
import AuthView from '../components/AuthView';

import SettingsView from '../components/SettingsView';
import WebcamTest from '../components/WebcamTest';
import { useSearchParams } from 'next/navigation';
import { Suspense } from 'react';

import { AppStep, Video, PreviewFrame, DetectedPerson, TimelineEntry, BlurType } from '../lib/types';
import * as api from '../lib/api';
import { loadClientModel, runVideoDetection } from '../lib/clientOnnxInference';

import { Shield, ArrowRight, ArrowLeft, RefreshCcw, Scan, Sparkles, Maximize, PenTool } from 'lucide-react';

function BlurApp() {
  const { addToast } = useToast();

  // State
  const [step, setStep] = useState<AppStep>('upload');
  const [videoId, setVideoId] = useState<number | null>(null);
  const [videoInfo, setVideoInfo] = useState<Video | null>(null);

  // Data
  const [previewFrames, setPreviewFrames] = useState<PreviewFrame[]>([]);
  const [selectedKeyframes, setSelectedKeyframes] = useState<Set<number>>(new Set());
  const [detectedPersons, setDetectedPersons] = useState<DetectedPerson[]>([]);
  const [blurSelections, setBlurSelections] = useState<Map<number, boolean>>(new Map());

  // Timeline Modal
  const [isTimelineOpen, setIsTimelineOpen] = useState(false);
  const [activePerson, setActivePerson] = useState<DetectedPerson | null>(null);
  const [timelineEntries, setTimelineEntries] = useState<TimelineEntry[]>([]);

  // Settings
  const [blurType, setBlurType] = useState<BlurType>('gaussian');
  const [blurStrength, setBlurStrength] = useState<number>(50);
  const [stickerImage, setStickerImage] = useState<string | null>(null); // base64

  // Export & Preview
  const [previewVideoUrl, setPreviewVideoUrl] = useState<string | null>(null);
  const [exportData, setExportData] = useState<{ downloadUrl: string, cloudinaryUrl?: string } | null>(null);

  // UI States
  const [isLoading, setIsLoading] = useState(false);
  const [isHowToOpen, setIsHowToOpen] = useState(false);
  const [menuGuideIndex, setMenuGuideIndex] = useState(0);
  const [detectionProgress, setDetectionProgress] = useState({ progress: 0, status: '' });
  const [theme, setTheme] = useState<'light' | 'dark'>('dark');

  // Client-side ONNX state — persisted in localStorage via SettingsView
  const [localVideoFile, setLocalVideoFile] = useState<File | null>(null);
  const [isClientOnnxMode, setIsClientOnnxMode] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('blur_onnx_client_mode') === 'true';
    }
    return false;
  });

  // Set Theme
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  // Handlers
  const handleUpload = async (file: File) => {
    setIsLoading(true);
    setLocalVideoFile(file);   // Keep local reference for client-side inference
    try {
      const vid = await api.uploadVideo(file);
      setVideoId(vid.video_id);
      setVideoInfo(vid);
      addToast('Video uploaded successfully', 'success');
      setStep('tools_selection');
      await fetchPreviewFrames(vid.video_id);
    } catch (err: any) {
      addToast(err.message || 'Upload failed', 'error');
    } finally {
      setIsLoading(false);
    }
  };

  const fetchPreviewFrames = async (vid: number) => {
    setIsLoading(true);
    try {
      const frames = await api.getPreviewFrames(vid);
      setPreviewFrames(frames);
    } catch (err: any) {
      addToast(err.message, 'error');
    } finally {
      setIsLoading(false);
    }
  };

  const handleKeyframesConfirm = async () => {
    if (!videoId) return;
    setIsLoading(true);
    try {
      await api.selectKeyframes(videoId, Array.from(selectedKeyframes));
      setStep('detecting');
      startDetection();
    } catch (err: any) {
      addToast(err.message, 'error');
    } finally {
      setIsLoading(false);
    }
  };


  const handleDetectAndSelect = async () => {
    if (!videoId) return;
    setIsLoading(true);

    const framesToUse = previewFrames.map(f => f.frame_number);
    setSelectedKeyframes(new Set(framesToUse));
    setStep('face_map');

    try {
      await api.selectKeyframes(videoId, framesToUse);

      if (isClientOnnxMode && localVideoFile && videoInfo) {
        // --- Client-side ONNX inference ---
        setDetectionProgress({ progress: 0, status: 'Loading model to your browser…' });
        await loadClientModel('/api/model-file');
        setDetectionProgress({ progress: 0, status: 'Detecting faces on your GPU…' });

        const frameResults = await runVideoDetection(
          localVideoFile, videoInfo.fps, videoInfo.total_frames, 2, 0.22,
          (pct) => setDetectionProgress({ progress: pct, status: `Detecting on your GPU… ${pct}%` }),
        );

        setDetectionProgress({ progress: 100, status: 'Sending to server for recognition…' });
        await api.submitClientDetections(videoId, frameResults);
        fetchResults();
      } else {
        // --- Server-side detection (original flow) ---
        startDetection(framesToUse);
      }
    } catch (err: any) {
      addToast(err.message, 'error');
      setIsLoading(false);
      setStep('tools_selection');
    }
  };

  const handleAutoBlur = async () => {
    if (!videoId) return;
    setIsLoading(true);

    const framesToUse = previewFrames.map(f => f.frame_number);
    setSelectedKeyframes(new Set(framesToUse));
    setStep('detecting');

    try {
      await api.selectKeyframes(videoId, framesToUse);

      if (isClientOnnxMode && localVideoFile && videoInfo) {
        // --- Client-side ONNX inference ---
        setDetectionProgress({ progress: 0, status: 'Loading model to your browser…' });
        await loadClientModel('/api/model-file');
        setDetectionProgress({ progress: 0, status: 'Detecting faces on your GPU…' });

        const frameResults = await runVideoDetection(
          localVideoFile, videoInfo.fps, videoInfo.total_frames, 2, 0.22,
          (pct) => setDetectionProgress({ progress: pct, status: `Detecting on your GPU… ${pct}%` }),
        );

        setDetectionProgress({ progress: 100, status: 'Sending to server for recognition…' });
        await api.submitClientDetections(videoId, frameResults);

        // Poll server until recognition pipeline finishes
        const interval = setInterval(async () => {
          try {
            const status = await api.checkStatus(videoId);
            setDetectionProgress({
              progress: status.progress || 100,
              status: status.status === 'processing' ? 'Running recognition on server…' : 'Finalizing…',
            });
            if (status.status === 'completed') {
              clearInterval(interval);
              const persons = await api.getRecognizedPersons(videoId);
              setDetectedPersons(persons);
              const payload = persons.map(p => ({ identity_id: p.id, should_blur: true }));
              await api.updateBlurSelections(videoId, payload);
              setStep('preview_blur');
              generatePreviewVideo();
            } else if (status.status === 'error') {
              clearInterval(interval);
              addToast(`Detection error: ${status.error}`, 'error');
              setStep('tools_selection');
              setIsLoading(false);
            }
          } catch { /* ignore */ }
        }, 2000);
      } else {
        // --- Server-side detection (original flow) ---
        await api.startDetection(videoId, framesToUse);

        const serverInterval = setInterval(async () => {
          try {
            const status = await api.checkStatus(videoId);
            setDetectionProgress({
              progress: status.progress || 0,
              status: status.status === 'processing' ? 'Auto-Blurring...' : 'Finalizing...'
            });
            if (status.status === 'completed') {
              clearInterval(serverInterval);
              const persons = await api.getRecognizedPersons(videoId);
              setDetectedPersons(persons);
              const payload = persons.map(p => ({ identity_id: p.id, should_blur: true }));
              await api.updateBlurSelections(videoId, payload);
              setStep('preview_blur');
              generatePreviewVideo();
            } else if (status.status === 'error') {
              clearInterval(serverInterval);
              addToast(`Detection error: ${status.error}`, 'error');
              setStep('tools_selection');
              setIsLoading(false);
            }
          } catch { /* ignore */ }
        }, 2000);
      }
    } catch (err: any) {
      addToast(err.message, 'error');
      setIsLoading(false);
      setStep('tools_selection');
    }
  };

  const startDetection = async (frames?: number[]) => {
    if (!videoId) return;
    const framesToUse = frames || Array.from(selectedKeyframes);
    try {
      await api.startDetection(videoId, framesToUse);

      const interval = setInterval(async () => {
        try {
          const status = await api.checkStatus(videoId);
          setDetectionProgress({
            progress: status.progress || 0,
            status: status.status === 'processing' ? 'Analyzing frames...' : 'Finalizing...'
          });

          if (status.status === 'completed') {
            clearInterval(interval);
            fetchResults();
          } else if (status.status === 'error') {
            clearInterval(interval);
            addToast(`Detection error: ${status.error}`, 'error');
            setStep('tools_selection');
          }
        } catch (e) {
          // ignore
        }
      }, 2000);

    } catch (err: any) {
      addToast(err.message, 'error');
      setStep('tools_selection');
    }
  };

  const fetchResults = async () => {
    if (!videoId) return;
    setIsLoading(true);
    try {
      const persons = await api.getRecognizedPersons(videoId);
      setDetectedPersons(persons);

      const sels = new Map();
      persons.forEach(p => sels.set(p.id, p.should_blur));
      setBlurSelections(sels);

      // Keep step as face_map instead of results
    } catch (err: any) {
      addToast(err.message, 'error');
    } finally {
      setIsLoading(false);
    }
  };
  const handleViewTimeline = async (person: DetectedPerson) => {
    if (!videoId) return;
    try {
      const timeline = await api.getTimeline(videoId, person.id);
      setActivePerson(person);
      setTimelineEntries(timeline);
      setIsTimelineOpen(true);
    } catch (err: any) {
      addToast(err.message, 'error');
    }
  };

  const saveBlurSelections = async () => {
    if (!videoId) return;
    setIsLoading(true);
    try {
      const payload = Array.from(blurSelections.entries()).map(([id, should_blur]) => ({ identity_id: id, should_blur }));
      await api.updateBlurSelections(videoId, payload);
      setStep('preview_blur');
      generatePreviewVideo();
    } catch (err: any) {
      addToast(err.message, 'error');
      setIsLoading(false);
    }
  };

  const saveBlurExceptSelections = async () => {
    if (!videoId) return;
    setIsLoading(true);
    try {
      // Invert: blur everyone EXCEPT the selected (checked) persons
      const payload = Array.from(blurSelections.entries()).map(([id, should_blur]) => ({ identity_id: id, should_blur: !should_blur }));
      await api.updateBlurSelections(videoId, payload);
      setStep('preview_blur');
      generatePreviewVideo();
    } catch (err: any) {
      addToast(err.message, 'error');
      setIsLoading(false);
    }
  };

  const generatePreviewVideo = async () => {
    if (!videoId) return;
    setIsLoading(true);
    setPreviewVideoUrl(null);
    try {
      const res = await api.renderPreview(videoId, blurType, blurStrength, blurType === 'sticker' ? (stickerImage ?? undefined) : undefined);
      setPreviewVideoUrl(`${res.preview_url}?t=${Date.now()}`);
    } catch (err: any) {
      addToast(err.message, 'error');
      setStep('blur_manager');
    } finally {
      setIsLoading(false);
    }
  };

  const triggerExport = async () => {
    handleExport(blurType, blurStrength);
  };

  const handleExport = async (type: BlurType, strength: number) => {
    if (!videoId) return;
    setIsLoading(true);
    try {
      const res = await api.exportVideo(videoId, type, strength, type === 'sticker' ? (stickerImage ?? undefined) : undefined);
      setExportData({ downloadUrl: res.download_url, cloudinaryUrl: res.cloudinary_url });
      addToast('Video exported successfully!', 'success');
      setStep('export');
    } catch (err: any) {
      addToast(err.message, 'error');
    } finally {
      setIsLoading(false);
    }
  };
  const resetFlow = () => {
    setStep('upload');
    setVideoId(null);
    setVideoInfo(null);
    setPreviewFrames([]);
    setSelectedKeyframes(new Set());
    setDetectedPersons([]);
    setPreviewVideoUrl(null);
    setExportData(null);
  };

  // Renders
  return (
    <div className="min-h-screen pb-20">
      {/* Main Content */}
      <main className="w-full h-full relative">
        <div className="transition-all duration-500">

          {step === 'upload' && (
            <div className="flex flex-col items-center justify-center pt-10 md:pt-20 fade-slide-in">
              <h1 className="text-4xl md:text-[4.5rem] font-black text-slate-800 tracking-tight leading-[1.1] text-center">
                Blur System For <br />
                <span className="text-gradient">Privacy Protection</span>
              </h1>
              <p className="text-slate-400 mt-6 text-sm md:text-lg font-bold tracking-widest uppercase">
                Blur your information
              </p>
              <div className="w-full mt-12 px-4 relative z-10">
                <VideoUpload onUpload={handleUpload} isLoading={isLoading} />
              </div>

              <section className="w-full max-w-[1200px] mt-20 px-4" aria-labelledby="workflow-title">
                <div className="mb-8 text-center">
                  <p className="text-xs font-black uppercase tracking-[0.25em] text-blue-600">Getting started</p>
                  <h2 id="workflow-title" className="mt-3 text-3xl md:text-4xl font-black tracking-tight text-slate-900">Four steps to a private video</h2>
                </div>
                <div className="space-y-5 md:space-y-7">
                  <article className="grid grid-cols-1 md:grid-cols-[0.85fr_1.15fr] items-center gap-6 md:gap-12 rounded-[2rem] border border-blue-100 bg-gradient-to-br from-white to-blue-50/70 p-7 md:p-10 shadow-sm">
                    <div><span className="text-sm font-black tracking-[0.2em] text-blue-500">01 / START HERE</span><h3 className="mt-3 text-4xl md:text-5xl font-black tracking-tight text-slate-900">Upload</h3></div>
                    <p className="text-base md:text-lg leading-relaxed text-slate-600">Choose an image or video. BlurSystem prepares a preview, then takes you to the tool menu.</p>
                  </article>

                  <article className="grid grid-cols-1 md:grid-cols-[0.85fr_1.15fr] items-center gap-6 md:gap-12 rounded-[2rem] border border-teal-100 bg-gradient-to-br from-white to-teal-50/70 p-7 md:p-10 shadow-sm">
                    <div><span className="text-sm font-black tracking-[0.2em] text-teal-600">02 / PICK YOUR WORKFLOW</span><h3 className="mt-3 text-4xl md:text-5xl font-black tracking-tight text-slate-900">Choose a tool</h3><p className="mt-3 text-slate-600">Browse the three options:</p></div>
                    <div className="rounded-2xl border border-white bg-white/80 p-5 shadow-sm" aria-live="polite">
                      {[
                        { title: 'AI-Auto-Blur', label: 'AUTOMATIC', text: 'Detect and blur all detected faces with minimal setup.' },
                        { title: 'Detect & Select', label: 'CHOOSE PEOPLE', text: 'Review detected identities and choose which people to blur.' },
                        { title: 'Manual Control', label: 'DRAW YOURSELF', text: 'Draw blur boxes over faces or objects and set when they appear.' },
                      ].map((menu, index) => index === menuGuideIndex && (
                        <div key={menu.title} className="min-h-32">
                          <span className="text-xs font-black tracking-[0.2em] text-teal-600">{menu.label} · {index + 1} OF 3</span>
                          <h4 className="mt-2 text-2xl font-black text-slate-900">{menu.title}</h4>
                          <p className="mt-2 text-sm md:text-base leading-relaxed text-slate-600">{menu.text}</p>
                        </div>
                      ))}
                      <div className="mt-4 flex items-center justify-between border-t border-slate-100 pt-4">
                        <button type="button" onClick={() => setMenuGuideIndex(index => (index + 2) % 3)} aria-label="Previous tool" className="flex h-10 w-10 items-center justify-center rounded-full border border-slate-200 text-slate-600 transition hover:bg-teal-50"><ArrowLeft className="h-4 w-4" /></button>
                        <div className="flex items-center gap-2">{[0, 1, 2].map(index => <button type="button" key={index} aria-label={`Show tool ${index + 1}`} onClick={() => setMenuGuideIndex(index)} className={`h-2.5 rounded-full transition-all ${index === menuGuideIndex ? 'w-7 bg-teal-600' : 'w-2.5 bg-slate-300 hover:bg-teal-300'}`} />)}</div>
                        <button type="button" onClick={() => setMenuGuideIndex(index => (index + 1) % 3)} aria-label="Next tool" className="flex h-10 w-10 items-center justify-center rounded-full border border-slate-200 text-slate-600 transition hover:bg-teal-50"><ArrowRight className="h-4 w-4" /></button>
                      </div>
                    </div>
                  </article>

                  <article className="grid grid-cols-1 md:grid-cols-[0.85fr_1.15fr] items-center gap-6 md:gap-12 rounded-[2rem] border border-indigo-100 bg-gradient-to-br from-white to-indigo-50/70 p-7 md:p-10 shadow-sm">
                    <div><span className="text-sm font-black tracking-[0.2em] text-indigo-600">03 / CHECK THE RESULT</span><h3 className="mt-3 text-4xl md:text-5xl font-black tracking-tight text-slate-900">Review &amp; render</h3></div>
                    <p className="text-base md:text-lg leading-relaxed text-slate-600">Play the preview and inspect every scene. Choose a render effect—Gaussian blur, pixelation, or black box—and adjust its strength.</p>
                  </article>

                  <article className="grid grid-cols-1 md:grid-cols-[0.85fr_1.15fr] items-center gap-6 md:gap-12 rounded-[2rem] border border-violet-100 bg-gradient-to-br from-white to-violet-50/70 p-7 md:p-10 shadow-sm">
                    <div><span className="text-sm font-black tracking-[0.2em] text-violet-600">04 / FINISH</span><h3 className="mt-3 text-4xl md:text-5xl font-black tracking-tight text-slate-900">Export</h3></div>
                    <p className="text-base md:text-lg leading-relaxed text-slate-600">When you are satisfied with the preview, export and download your protected image or video.</p>
                  </article>
                </div>
                <p className="mt-5 rounded-2xl border border-amber-200 bg-amber-50 px-5 py-4 text-sm leading-relaxed text-amber-900"><strong>Check before exporting:</strong> AI can miss faces or sensitive areas. Review the rendered preview and add any missed blur areas yourself with Manual Control.</p>
              </section>

              {/* Feature cards */}
              <div className="w-full max-w-[1200px] mt-28 px-4">
                <div className="text-center mb-10">
                  <p className="text-blue-600 text-xs font-black tracking-[0.25em] uppercase">Privacy, your way</p>
                  <h2 className="text-3xl md:text-4xl font-black text-slate-800 tracking-tight mt-3">One workspace. Three ways to protect.</h2>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
                  {[
                    { icon: Sparkles, title: 'Full Auto-Blur', text: 'Detect and blur every face automatically for fast, hands-off protection.', iconClass: 'bg-blue-50 text-blue-600' },
                    { icon: Shield, title: 'Selective Privacy', text: 'Choose which detected people should be blurred and which can remain visible.', iconClass: 'bg-teal-50 text-teal-600' },
                    { icon: PenTool, title: 'Manual Redaction', text: 'Draw custom blur regions over faces, objects, or other sensitive details.', iconClass: 'bg-indigo-50 text-indigo-600' },
                  ].map(({ icon: Icon, title, text, iconClass }) => (
                    <div key={title} className="group rounded-[2rem] border border-white bg-white/80 p-7 md:p-8 shadow-lg shadow-slate-900/5 backdrop-blur transition-all duration-300 hover:-translate-y-1 hover:shadow-xl">
                      <div className={`mb-6 flex h-12 w-12 items-center justify-center rounded-2xl ${iconClass}`}><Icon className="h-6 w-6" /></div>
                      <h3 className="text-lg font-black text-slate-800">{title}</h3>
                      <p className="mt-3 text-sm leading-relaxed text-slate-500">{text}</p>
                    </div>
                  ))}
                </div>
              </div>

            </div>
          )}

          {step === 'tools_selection' && (
            <div className="fade-slide-in flex flex-col">
              <div className="flex justify-between items-center mb-8">
                <button
                  onClick={resetFlow}
                  className="flex items-center gap-2 px-5 py-2 rounded-xl border border-slate-200 bg-white font-bold text-slate-700 hover:bg-slate-50 transition-colors shadow-sm"
                >
                  <ArrowLeft className="w-4 h-4" /> Go Back
                </button>
                <div className="flex items-center gap-4">
                  <div className="flex items-center gap-2 px-4 py-2 rounded-full bg-green-50 text-green-600 text-xs font-bold uppercase tracking-wider">
                    <span className="w-2 h-2 rounded-full bg-green-500"></span> Ready
                  </div>
                  <button className="px-6 py-2 rounded-full border-2 border-blue-100 text-blue-600 font-bold hover:bg-blue-50 transition-colors uppercase tracking-wider text-sm">
                    Preview
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
                {/* Left Side: Preview */}
                <div className="space-y-6">
                  <div className="glass-panel p-2 rounded-[2rem] overflow-hidden">
                    {previewFrames.length > 0 ? (
                      <img src={previewFrames[0].thumbnail_url} className="w-full rounded-[1.5rem] object-cover aspect-video" alt="Video Preview" />
                    ) : (
                      <div className="w-full aspect-video bg-slate-100 rounded-[1.5rem] flex items-center justify-center text-slate-400">Loading preview...</div>
                    )}
                  </div>

                  <div className="glass-panel p-8 rounded-[2rem]">
                    <div className="flex items-center gap-2 mb-6">
                      <div className="text-slate-400">
                        <Shield className="w-5 h-5" />
                      </div>
                      <h3 className="font-black text-slate-800 tracking-widest text-sm">SETTINGS</h3>
                    </div>
                    <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-4">ENGINE_PRESET</h4>

                    <div className="space-y-3">
                      <button className="w-full flex items-center gap-4 p-4 rounded-xl bg-blue-600 text-white font-bold transition-transform shadow-lg shadow-blue-500/20">
                        <div className="w-6 h-6 rounded-md bg-white flex items-center justify-center">
                          <div className="w-2.5 h-2.5 rounded-full bg-blue-600"></div>
                        </div>
                        GAUSSIAN BLUR
                      </button>
                      <button className="w-full flex items-center gap-4 p-4 rounded-xl border border-slate-100 bg-white text-slate-500 font-bold hover:bg-slate-50 transition-colors">
                        <div className="w-6 h-6 rounded-md border border-slate-200 flex items-center justify-center"></div>
                        <span className="w-4 h-4 bg-green-500 rounded-sm"></span> PIXELATE
                      </button>
                      <button className="w-full flex items-center gap-4 p-4 rounded-xl border border-slate-100 bg-white text-slate-500 font-bold hover:bg-slate-50 transition-colors">
                        <div className="w-6 h-6 rounded-md border border-slate-200 flex items-center justify-center"></div>
                        <span className="w-4 h-4 bg-slate-800 rounded-sm"></span> BLACK BOX
                      </button>
                    </div>

                    {/* Inference Backend moved to Settings page (?tab=settings) */}
                  </div>
                </div>

                {/* Right Side: Tools */}
                <div className="pl-0 lg:pl-4">
                  <h2 className="text-[2.5rem] font-black text-slate-800 tracking-tight leading-none mb-1">TOOLS</h2>
                  <div className="flex items-center justify-between mb-8">
                    <p className="text-slate-500 font-medium">Choose how to protect your media.</p>
                    <button type="button" onClick={() => setIsHowToOpen(true)} className="text-sm font-bold text-blue-600 hover:text-blue-800">Explain the 3 tools</button>
                  </div>

                  <div className="space-y-6">
                    {/* AI Auto-Blur */}
                    <div
                      onClick={handleAutoBlur}
                      className="relative glass-panel p-8 rounded-[2rem] border-2 border-blue-100 hover:border-blue-500 transition-colors cursor-pointer group"
                    >
                      <div className="absolute top-0 right-8 -translate-y-1/2 bg-blue-600 text-white text-[10px] font-black uppercase tracking-widest px-4 py-1.5 rounded-full shadow-lg">
                        Recommended
                      </div>
                      <div className="w-14 h-14 rounded-2xl bg-blue-600 flex items-center justify-center mb-6 shadow-lg shadow-blue-500/30 group-hover:scale-110 transition-transform">
                        <Sparkles className="w-7 h-7 text-white" />
                      </div>
                      <h3 className="text-2xl font-black text-slate-800 mb-2">AI AUTO-BLUR</h3>
                      <p className="text-slate-500 font-medium">Full AI Detection.</p>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                      {/* Detect & Select */}
                      <div
                        onClick={handleDetectAndSelect}
                        className="glass-panel p-8 rounded-[2rem] border-2 border-[#dcfce7] hover:border-teal-400 transition-colors cursor-pointer group"
                      >
                        <div className="w-14 h-14 rounded-2xl bg-teal-500 flex items-center justify-center mb-6 shadow-lg shadow-teal-500/30 group-hover:scale-110 transition-transform">
                          <Maximize className="w-7 h-7 text-white" />
                        </div>
                        <h3 className="text-xl font-black text-slate-800 mb-2 leading-tight">DETECT & SELECT</h3>
                        <p className="text-slate-500 font-medium text-sm">AI Detection and Select Specifics Face.</p>
                      </div>

                      {/* Manual Control */}
                      <div
                        onClick={() => setStep('manual_control')}
                        className="glass-panel p-8 rounded-[2rem] border-2 border-purple-100 hover:border-indigo-400 transition-colors cursor-pointer group"
                      >
                        <div className="w-14 h-14 rounded-2xl bg-indigo-500 flex items-center justify-center mb-6 shadow-lg shadow-indigo-500/30 group-hover:scale-110 transition-transform">
                          <PenTool className="w-7 h-7 text-white" />
                        </div>
                        <h3 className="text-xl font-black text-slate-800 mb-2 leading-tight">MANUAL CONTROL</h3>
                        <p className="text-slate-500 font-medium text-sm">Crop,Drawing Shape for blur</p>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {step === 'manual_control' && videoId && (
            videoInfo?.total_frames === 1 ? (
              <ImageManualRedaction
                videoId={videoId}
                previewFrames={previewFrames}
                onSave={(type, strength) => {
                  setBlurType(type);
                  setBlurStrength(strength);
                  setStep('preview_blur');
                  generatePreviewVideo();
                }}
                onCancel={() => setStep('tools_selection')}
              />
            ) : (
              <ManualControl
                videoId={videoId}
                videoInfo={videoInfo}
                previewFrames={previewFrames}
                onSave={() => {
                  setStep('preview_blur');
                  generatePreviewVideo();
                }}
                onCancel={() => setStep('tools_selection')}
              />
            )
          )}

          {step === 'detecting' && (
            <div className="fade-slide-in flex flex-col items-center justify-center min-h-[400px]">
              <div className="glass-panel p-8 md:p-12 rounded-[2rem] w-full max-w-2xl text-center space-y-8">
                <div className="w-20 h-20 bg-blue-500/10 text-blue-600 rounded-full flex items-center justify-center mx-auto mb-4">
                  <Sparkles className="w-10 h-10 animate-pulse" />
                </div>
                <h2 className="text-3xl font-black text-slate-800">AI Auto-Blur in Progress</h2>
                <p className="text-slate-500 text-lg">We are analyzing the frames and detecting faces...</p>
                <div className="pt-4">
                  <DetectionProgress progress={detectionProgress.progress} statusText={detectionProgress.status} />
                </div>
              </div>
            </div>
          )}

          {step === 'face_map' && (
            <div className="fade-slide-in flex flex-col">
              <div className="grid grid-cols-1 xl:grid-cols-5 gap-8">

                {/* Left Side: Video Player */}
                <div className="xl:col-span-3 space-y-6">
                  <div className="glass-panel p-2 rounded-[2rem]">
                    {previewFrames.length > 0 ? (
                      <img src={previewFrames[0].thumbnail_url} className="w-full rounded-[1.5rem] object-cover aspect-video" alt="Video Preview" />
                    ) : (
                      <div className="w-full aspect-video bg-slate-100 rounded-[1.5rem] flex items-center justify-center text-slate-400">Loading preview...</div>
                    )}
                  </div>

                  <button
                    onClick={handleKeyframesConfirm}
                    disabled={isLoading}
                    className="w-full glass-panel py-5 rounded-[1.5rem] flex items-center justify-center gap-2 text-slate-800 font-bold hover:bg-slate-50 transition-colors text-lg shadow-sm"
                  >
                    <RefreshCcw className="w-5 h-5" /> Scan New Frame
                  </button>
                </div>

                {/* Right Side: Settings & Faces */}
                <div className="xl:col-span-2 glass-panel p-8 rounded-[2rem] flex flex-col">
                  <div className="mb-6 border-b border-slate-100 pb-6">
                    <h2 className="text-[2.5rem] font-black text-slate-800 tracking-tight leading-none mb-2">Face Map</h2>
                    <p className="text-slate-500 font-medium">{detectedPersons.length} identities found.</p>
                  </div>

                  <div className="flex-1 min-h-[150px]">
                    {isLoading && detectionProgress.progress > 0 ? (
                      <div className="py-8">
                        <DetectionProgress progress={detectionProgress.progress} statusText={detectionProgress.status} />
                      </div>
                    ) : isLoading ? (
                      <SkeletonGrid count={2} />
                    ) : detectedPersons.length === 0 ? (
                      <div className="text-slate-400 text-center py-8">No faces detected yet. Use the scan option to detect.</div>
                    ) : (
                      <RecognitionResults
                        persons={detectedPersons}
                        onViewTimeline={handleViewTimeline}
                        selections={blurSelections}
                        onToggleSelection={(id) => {
                          setBlurSelections(prev => {
                            const newMap = new Map(prev);
                            newMap.set(id, !prev.get(id));
                            return newMap;
                          });
                        }}
                      />
                    )}
                  </div>

                  <div className="mt-8 space-y-8">
                    <div>
                      <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-4">ENGINE_PRESET</h4>
                      <div className="space-y-3">
                        <button onClick={() => setBlurType('gaussian')} className={`w-full flex items-center gap-4 p-4 rounded-xl font-bold transition-transform ${blurType === 'gaussian' ? 'bg-blue-600 text-white shadow-lg shadow-blue-500/20' : 'border border-slate-100 bg-white text-slate-500 hover:bg-slate-50'}`}>
                          <div className={`w-6 h-6 rounded-md flex items-center justify-center ${blurType === 'gaussian' ? 'bg-white' : 'border border-slate-200'}`}>
                            <div className={`w-2.5 h-2.5 rounded-full ${blurType === 'gaussian' ? 'bg-blue-600' : 'bg-transparent'}`}></div>
                          </div>
                          GAUSSIAN BLUR
                        </button>
                        <button onClick={() => setBlurType('pixelate')} className={`w-full flex items-center gap-4 p-4 rounded-xl font-bold transition-transform ${blurType === 'pixelate' ? 'bg-green-500 text-white shadow-lg shadow-green-500/20' : 'border border-slate-100 bg-white text-slate-500 hover:bg-slate-50'}`}>
                          <div className={`w-6 h-6 rounded-md flex items-center justify-center ${blurType === 'pixelate' ? 'bg-white' : 'border border-slate-200'}`}>
                            <span className={`w-4 h-4 rounded-sm ${blurType === 'pixelate' ? 'bg-green-500' : 'bg-green-500'}`}></span>
                          </div>
                          PIXELATE
                        </button>
                        <button onClick={() => { setBlurType('black'); }} className={`w-full flex items-center gap-4 p-4 rounded-xl font-bold transition-transform ${blurType === 'black' ? 'bg-slate-800 text-white shadow-lg shadow-slate-800/20' : 'border border-slate-100 bg-white text-slate-500 hover:bg-slate-50'}`}>
                          <div className={`w-6 h-6 rounded-md flex items-center justify-center ${blurType === 'black' ? 'bg-white' : 'border border-slate-200'}`}>
                            <span className={`w-4 h-4 rounded-sm ${blurType === 'black' ? 'bg-slate-800' : 'bg-slate-800'}`}></span>
                          </div>
                          BLACK BOX
                        </button>

                        {/* Sticker / Custom Image option */}
                        <button
                          onClick={() => setBlurType('sticker')}
                          className={`w-full flex items-center gap-4 p-4 rounded-xl font-bold transition-transform ${blurType === 'sticker'
                              ? 'bg-purple-600 text-white shadow-lg shadow-purple-500/20'
                              : 'border border-slate-100 bg-white text-slate-500 hover:bg-slate-50'
                            }`}
                        >
                          <div className={`w-6 h-6 rounded-md flex items-center justify-center overflow-hidden ${blurType === 'sticker' ? 'bg-white' : 'border border-slate-200'
                            }`}>
                            {stickerImage
                              ? <img src={`data:image/png;base64,${stickerImage}`} className="w-full h-full object-cover" alt="sticker" />
                              : <span className="text-base leading-none">{blurType === 'sticker' ? '✅' : '🖼️'}</span>
                            }
                          </div>
                          CUSTOM STICKER
                        </button>

                        {/* Sticker upload zone — visible only when sticker mode active */}
                        {blurType === 'sticker' && (
                          <div className="ml-1 mt-1 space-y-3">

                            {/* Tips */}
                            <div className="rounded-xl bg-purple-50 border border-purple-100 p-3 space-y-1.5">
                              <p className="text-[10px] font-black text-purple-500 uppercase tracking-widest">💡 Tips for best result</p>
                              <ul className="text-[10px] text-slate-500 space-y-0.5 leading-relaxed">
                                <li>• <b>PNG with transparency</b> works best — background stays clean</li>
                                <li>• Recommended size: <b>200×200 px</b> or square ratio</li>
                                <li>• Avoid very thin images — it will be stretched to face shape</li>
                                <li>• Emoji-style or icon stickers look great on faces</li>
                              </ul>
                            </div>

                            {/* Default presets */}
                            <div>
                              <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-2">Quick presets</p>
                              <div className="grid grid-cols-5 gap-1.5">
                                {[
                                  { emoji: '😊', label: 'Happy' },
                                  { emoji: '😎', label: 'Cool' },
                                  { emoji: '🤡', label: 'Clown' },
                                  { emoji: '❓', label: 'Unknown' },
                                  { emoji: '🚫', label: 'No' },
                                  { emoji: '⭐', label: 'Star' },
                                  { emoji: '🐱', label: 'Cat' },
                                  { emoji: '🎭', label: 'Mask' },
                                  { emoji: '👽', label: 'Alien' },
                                  { emoji: '🤖', label: 'Robot' },
                                ].map(({ emoji, label }) => {
                                  const handlePresetClick = () => {
                                    const canvas = document.createElement('canvas');
                                    canvas.width = 200; canvas.height = 200;
                                    const ctx = canvas.getContext('2d')!;
                                    ctx.clearRect(0, 0, 200, 200);
                                    ctx.font = '160px serif';
                                    ctx.textAlign = 'center';
                                    ctx.textBaseline = 'middle';
                                    ctx.fillText(emoji, 100, 108);
                                    const dataUrl = canvas.toDataURL('image/png');
                                    setStickerImage(dataUrl.split(',')[1]);
                                  };
                                  return (
                                    <button
                                      key={emoji}
                                      onClick={handlePresetClick}
                                      title={label}
                                      className="flex flex-col items-center gap-0.5 p-1.5 rounded-xl hover:bg-purple-100 transition-colors group"
                                    >
                                      <span className="text-2xl leading-none group-hover:scale-110 transition-transform inline-block">{emoji}</span>
                                      <span className="text-[8px] text-slate-400 font-semibold">{label}</span>
                                    </button>
                                  );
                                })}
                              </div>
                            </div>

                            {/* Divider */}
                            <div className="flex items-center gap-2">
                              <div className="flex-1 h-px bg-slate-100" />
                              <span className="text-[9px] font-bold text-slate-300 uppercase tracking-widest">or upload your own</span>
                              <div className="flex-1 h-px bg-slate-100" />
                            </div>

                            {/* Upload zone */}
                            <label
                              htmlFor="sticker-upload"
                              className={`flex flex-col items-center justify-center gap-2 w-full p-3 rounded-xl border-2 border-dashed cursor-pointer transition-colors ${stickerImage
                                  ? 'border-purple-400 bg-purple-50'
                                  : 'border-slate-200 hover:border-purple-400 hover:bg-purple-50'
                                }`}
                            >
                              {stickerImage ? (
                                <>
                                  <img
                                    src={`data:image/png;base64,${stickerImage}`}
                                    className="h-12 object-contain rounded-lg"
                                    alt="Sticker preview"
                                  />
                                  <span className="text-[10px] font-bold text-purple-600 uppercase tracking-widest">Active — click to change</span>
                                </>
                              ) : (
                                <>
                                  <span className="text-xl">🖼️</span>
                                  <span className="text-[10px] font-bold text-slate-400 uppercase tracking-widest text-center">
                                    PNG / JPG / WebP<br />
                                    <span className="normal-case font-medium text-slate-300">200×200px square recommended</span>
                                  </span>
                                </>
                              )}
                            </label>
                            <input
                              id="sticker-upload"
                              type="file"
                              accept="image/png,image/jpeg,image/webp,image/gif"
                              className="hidden"
                              onChange={(e) => {
                                const file = e.target.files?.[0];
                                if (!file) return;
                                const reader = new FileReader();
                                reader.onload = (ev) => {
                                  const result = ev.target?.result as string;
                                  setStickerImage(result.split(',')[1]);
                                };
                                reader.readAsDataURL(file);
                                e.target.value = '';
                              }}
                            />
                            {stickerImage && (
                              <button
                                onClick={() => setStickerImage(null)}
                                className="w-full text-[10px] font-bold text-red-400 hover:text-red-600 uppercase tracking-widest transition-colors"
                              >
                                ✕ Remove sticker
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Inference Backend moved to Settings page (?tab=settings) */}

                    <div>
                      <div className="flex justify-between items-center mb-4">
                        <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest">BLUR INTENSITY</h4>
                        <span className="text-xs font-bold text-blue-600 bg-blue-50 px-3 py-1 rounded-full">{blurStrength}px</span>
                      </div>
                      <input
                        type="range"
                        min="1" max="100"
                        value={blurStrength}
                        onChange={(e) => setBlurStrength(parseInt(e.target.value))}
                        className="w-full h-2 bg-slate-200 rounded-lg appearance-none cursor-pointer"
                      />
                      <div className="flex justify-between mt-2 text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                        <span>SUBTLE</span>
                        <span>ABSOLUTE</span>
                      </div>
                    </div>

                    <div className="space-y-3 pt-4">
                      <button
                        onClick={saveBlurSelections}
                        disabled={isLoading}
                        className="w-full bg-[#cce0ff] text-blue-600 font-bold py-4 rounded-[1.5rem] flex justify-center items-center gap-2 hover:bg-blue-200 transition-colors disabled:opacity-50"
                      >
                        {isLoading ? <RefreshCcw className="w-5 h-5 animate-spin" /> : <Scan className="w-5 h-5" />} Blur Selected Person (Track)
                      </button>
                      <button
                        onClick={saveBlurExceptSelections}
                        disabled={isLoading}
                        className="w-full bg-slate-200 text-slate-600 font-bold py-4 rounded-[1.5rem] flex justify-center items-center gap-2 hover:bg-slate-300 transition-colors disabled:opacity-50"
                      >
                        {isLoading ? <RefreshCcw className="w-5 h-5 animate-spin" /> : <Shield className="w-5 h-5" />} Blur EVERYONE EXCEPT Selected
                      </button>
                    </div>
                  </div>

                </div>
              </div>
            </div>
          )}


          {step === 'preview_blur' && (
            <div className="space-y-6 fade-slide-in">
              <div className="flex justify-between items-end max-w-4xl mx-auto mb-6">
                <div>
                  <h2 className="text-3xl font-black text-slate-800 dark:text-slate-100 tracking-tight text-color-black">Preview Results</h2>
                  <p className="text-slate-500 dark:text-slate-400 mt-2">Review the video with blur applied before final export.</p>
                </div>
                <div className="flex gap-4">
                  <button onClick={() => setStep('face_map')} className="p-3 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors">
                    <ArrowLeft className="w-5 h-5 text-color-black" />
                  </button>
                  <button
                    onClick={triggerExport}
                    disabled={isLoading}
                    className="flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white px-6 py-3 rounded-xl font-bold transition-transform hover:-translate-y-1 active:translate-y-0 disabled:opacity-50 disabled:pointer-events-none shadow-lg shadow-blue-500/20"
                  >
                    Continue to Export <ArrowRight className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {videoInfo?.total_frames === 1 ? (
                <div className="rounded-[2rem] overflow-hidden shadow-2xl border border-slate-200 dark:border-slate-700 relative bg-black flex items-center justify-center min-h-[400px]">
                  {isLoading ? (
                    <div className="absolute inset-0 flex items-center justify-center bg-slate-900/50 backdrop-blur-sm z-10">
                      <div className="flex flex-col items-center gap-4">
                        <RefreshCcw className="w-8 h-8 text-white animate-spin" />
                        <span className="text-white font-bold tracking-widest text-sm">RENDERING PREVIEW...</span>
                      </div>
                    </div>
                  ) : null}
                  {previewVideoUrl ? (
                    <img src={previewVideoUrl} className="w-full max-h-[70vh] object-contain" alt="Preview Result" />
                  ) : (
                    <div className="text-slate-400 font-bold text-sm">Rendering preview...</div>
                  )}
                </div>
              ) : (
                <VideoPreviewPlayer src={previewVideoUrl || ''} isLoading={isLoading} />
              )}
            </div>
          )}

          {step === 'export' && (
            <div className="space-y-6 fade-slide-in">
              <div className="flex justify-between items-end max-w-3xl mx-auto mb-6">
                <h2 className="text-3xl font-black text-slate-800 dark:text-slate-100 tracking-tight text-color-black">
                  {videoInfo?.total_frames === 1 ? 'Export Image' : 'Export Video'}
                </h2>
                {!exportData && (
                  <button onClick={() => setStep('preview_blur')} className="p-3 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors">
                    <ArrowLeft className="w-5 h-5" />
                  </button>
                )}
              </div>

              <ExportPanel
                initialBlurType={blurType}
                initialStrength={blurStrength}
                onSettingsChange={() => setExportData(null)}
                onExport={(type, strength) => {
                  setBlurType(type);
                  setBlurStrength(strength);
                  handleExport(type, strength);
                }}
                onStartOver={resetFlow}
                isExporting={isLoading}
                downloadUrl={exportData?.downloadUrl || null}
                cloudinaryUrl={exportData?.cloudinaryUrl}
                isImage={videoInfo?.total_frames === 1}
                stickerImage={stickerImage}
                summary={{
                  personsBlurred: [...blurSelections.entries()].filter(([, v]) => v).length,
                  totalPersons: detectedPersons.length,
                  blurMode: blurType,
                }}
              />
            </div>
          )}

        </div>
      </main>

      {/* Modals */}
      <Timeline
        isOpen={isTimelineOpen}
        onClose={() => setIsTimelineOpen(false)}
        person={activePerson}
        entries={timelineEntries}
      />

      {isHowToOpen && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-sm" onMouseDown={event => { if (event.target === event.currentTarget) setIsHowToOpen(false); }}>
          <section role="dialog" aria-modal="true" aria-labelledby="how-to-title" className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-3xl bg-white p-6 shadow-2xl md:p-9">
            <div className="flex items-start justify-between gap-4">
              <div><p className="text-xs font-black uppercase tracking-[0.2em] text-blue-600">Upload → choose a tool → review → export</p><h2 id="how-to-title" className="mt-2 text-3xl font-black text-slate-900">How to use BlurSystem</h2></div>
              <button type="button" onClick={() => setIsHowToOpen(false)} aria-label="Close guide" className="rounded-full px-3 py-1 text-2xl leading-none text-slate-400 hover:bg-slate-100 hover:text-slate-700">×</button>
            </div>
            <div className="mt-7 space-y-4">
              <article className="rounded-2xl bg-blue-50 p-5"><h3 className="text-lg font-black text-blue-800">AI-Auto-Blur</h3><p className="mt-2 text-sm leading-relaxed text-slate-700">Automatically detects faces and blurs all detected people. Choose this for the fastest, hands-off workflow.</p></article>
              <article className="rounded-2xl bg-teal-50 p-5"><h3 className="text-lg font-black text-teal-800">Detect&amp;Select</h3><p className="mt-2 text-sm leading-relaxed text-slate-700">Detects and groups faces by identity so you can choose which people to blur and which to leave visible.</p></article>
              <article className="rounded-2xl bg-indigo-50 p-5"><h3 className="text-lg font-black text-indigo-800">Manual Control</h3><p className="mt-2 text-sm leading-relaxed text-slate-700">Draw a blur box over a face or any object, set the time range, and optionally track it as it moves. Use frame stepping for precise placement.</p></article>
            </div>
            <div className="mt-5 rounded-2xl border border-slate-200 p-5">
              <h3 className="font-black text-slate-800">Preview and export</h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">After choosing a tool, review the rendered preview before exporting. Pick a render effect such as Gaussian blur, pixelation, or a black box; Manual Control also offers frosted glass.</p>
            </div>
            <div className="mt-4 rounded-2xl border border-amber-200 bg-amber-50 p-5">
              <h3 className="font-black text-amber-900">Privacy check</h3>
              <p className="mt-2 text-sm leading-relaxed text-amber-900">AI may miss a face or sensitive area. Always inspect the preview. If anything is missed, return to Manual Control and add a blur box yourself before exporting.</p>
            </div>
            <div className="mt-6 flex justify-end"><button type="button" onClick={() => setIsHowToOpen(false)} className="rounded-xl bg-blue-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-blue-700">Got it</button></div>
          </section>
        </div>
      )}
    </div>
  );
}

function MainContent() {
  const searchParams = useSearchParams();
  const tab = searchParams.get('tab');

  if (tab === 'history') {
    return <HistoryView />;
  }

  if (tab === 'settings') {
    return <SettingsView />;
  }

  if (tab === 'webcam') {
    return <WebcamTest outputOnly={searchParams.get('output') === '1'} />;
  }

  if (tab === 'login') {
    return <AuthView />;
  }

  return <BlurApp />;
}

export default function Page() {
  return (
    <Suspense fallback={<div className="h-full w-full bg-white dark:bg-slate-900" />}>
      <MainContent />
    </Suspense>
  );
}
