import io
import math
import os
import numpy as np
import soundfile as sf
import torch
import torch.nn as nn
import torchaudio

# Konfigurasi identik dengan pipeline training SEResNet_2D
TARGET_SR = 16000
N_MELS = 80
N_FFT = 400
HOP_LENGTH = 160
IN_CHANNELS = 3
MAX_DURATION_SEC = 7.5
MAX_SAMPLES = int(TARGET_SR * MAX_DURATION_SEC)  # 120.000 sampel

# Threshold optimal dari titik EER evaluasi (10.85% EER)
DEFAULT_EER_THRESHOLD = 0.288619


class SEBlock(nn.Module):
    def __init__(self, channels: int, reduction: int = 8):
        super().__init__()
        mid_channels = max(channels // reduction, 4)
        self.squeeze = nn.AdaptiveAvgPool2d(1)
        self.excitation = nn.Sequential(
            nn.Linear(channels, mid_channels, bias=False),
            nn.SiLU(inplace=True),
            nn.Linear(mid_channels, channels, bias=False),
            nn.Sigmoid(),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        b, c, _, _ = x.size()
        weights = self.squeeze(x).view(b, c)
        weights = self.excitation(weights).view(b, c, 1, 1)
        return x * weights


class SEBasicBlock(nn.Module):
    def __init__(self, in_channels: int, out_channels: int, stride: int = 1, reduction: int = 8):
        super().__init__()
        self.conv1 = nn.Conv2d(in_channels, out_channels, kernel_size=3, stride=stride, padding=1, bias=False)
        self.bn1 = nn.BatchNorm2d(out_channels)
        self.act = nn.SiLU(inplace=True)
        self.conv2 = nn.Conv2d(out_channels, out_channels, kernel_size=3, stride=1, padding=1, bias=False)
        self.bn2 = nn.BatchNorm2d(out_channels)
        self.se = SEBlock(out_channels, reduction=reduction)

        if stride != 1 or in_channels != out_channels:
            self.shortcut = nn.Sequential(
                nn.Conv2d(in_channels, out_channels, kernel_size=1, stride=stride, bias=False),
                nn.BatchNorm2d(out_channels),
            )
        else:
            self.shortcut = nn.Identity()

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        identity = self.shortcut(x)
        out = self.act(self.bn1(self.conv1(x)))
        out = self.se(self.bn2(self.conv2(out)))
        return self.act(out + identity)


class SEResNet(nn.Module):
    def __init__(self, in_channels: int = IN_CHANNELS, num_classes: int = 2, dropout_rate: float = 0.5):
        super().__init__()
        self.stem = nn.Sequential(
            nn.Conv2d(in_channels, 32, kernel_size=3, stride=1, padding=1, bias=False),
            nn.BatchNorm2d(32),
            nn.SiLU(inplace=True),
        )
        self.stage1 = self._make_stage(32, 32, num_blocks=2, stride=1)
        self.stage2 = self._make_stage(32, 64, num_blocks=2, stride=2)
        self.stage3 = self._make_stage(64, 128, num_blocks=2, stride=2)
        self.stage4 = self._make_stage(128, 128, num_blocks=2, stride=2)

        self.avg_pool = nn.AdaptiveAvgPool2d((1, 1))
        self.max_pool = nn.AdaptiveMaxPool2d((1, 1))

        self.classifier = nn.Sequential(
            nn.Dropout(p=dropout_rate),
            nn.Linear(256, 64, bias=False),
            nn.BatchNorm1d(64),
            nn.SiLU(inplace=True),
            nn.Dropout(p=dropout_rate * 0.6),
            nn.Linear(64, num_classes),
        )

    @staticmethod
    def _make_stage(in_channels: int, out_channels: int, num_blocks: int, stride: int) -> nn.Sequential:
        layers = [SEBasicBlock(in_channels, out_channels, stride=stride)]
        for _ in range(1, num_blocks):
            layers.append(SEBasicBlock(out_channels, out_channels, stride=1))
        return nn.Sequential(*layers)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        x = self.stem(x)
        x = self.stage1(x)
        x = self.stage2(x)
        x = self.stage3(x)
        x = self.stage4(x)
        avg_feat = self.avg_pool(x).flatten(1)
        max_feat = self.max_pool(x).flatten(1)
        return self.classifier(torch.cat([avg_feat, max_feat], dim=1))


class DeepfakeAudioDetector:
    def __init__(self, model_path: str, threshold: float = DEFAULT_EER_THRESHOLD):
        self.device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        self.threshold = float(threshold)

        if not os.path.exists(model_path):
            raise FileNotFoundError(
                f"File model tidak ditemukan di '{model_path}'. "
                "Pastikan final_model.pt sudah diletakkan di folder weights/."
            )

        self.model = SEResNet(in_channels=IN_CHANNELS, num_classes=2, dropout_rate=0.5).to(self.device)
        checkpoint = torch.load(model_path, map_location=self.device, weights_only=False)

        state_dict = (
            checkpoint["model_state_dict"]
            if isinstance(checkpoint, dict) and "model_state_dict" in checkpoint
            else checkpoint
        )
        self.model.load_state_dict(state_dict)
        self.model.eval()

        self.mel_extractor = torchaudio.transforms.MelSpectrogram(
            sample_rate=TARGET_SR,
            n_fft=N_FFT,
            win_length=N_FFT,
            hop_length=HOP_LENGTH,
            n_mels=N_MELS,
            f_min=0.0,
            f_max=float(TARGET_SR) / 2.0,
            power=2.0,
        )

    def _decode_bytes(self, file_bytes: bytes) -> tuple[torch.Tensor, float]:
        """Membaca bytes audio (WAV/FLAC/OGG/MP3/M4A), konversi ke mono 16kHz, dan kembalikan durasi asli."""
        try:
            data, orig_sr = sf.read(io.BytesIO(file_bytes), dtype="float32")
            if data.ndim > 1:
                data = np.mean(data, axis=1)
            waveform = torch.from_numpy(np.asarray(data, dtype=np.float32))
        except Exception:
            wav_t, orig_sr = torchaudio.load(io.BytesIO(file_bytes))
            waveform = wav_t.mean(dim=0).to(torch.float32) if wav_t.ndim > 1 else wav_t.to(torch.float32)

        duration_sec = waveform.numel() / float(orig_sr)
        if int(orig_sr) != TARGET_SR:
            waveform = torchaudio.functional.resample(waveform, orig_freq=int(orig_sr), new_freq=TARGET_SR)
        return waveform, duration_sec

    def _extract_features(self, waveform: torch.Tensor) -> torch.Tensor:
        num_samples = waveform.numel()
        if num_samples == 0:
            raise ValueError("File audio kosong atau tidak mengandung sinyal suara.")

        if num_samples > MAX_SAMPLES:
            waveform = waveform[:MAX_SAMPLES]
        elif num_samples < MAX_SAMPLES:
            repeats = math.ceil(MAX_SAMPLES / num_samples)
            waveform = waveform.repeat(repeats)[:MAX_SAMPLES]

        mel_spec = self.mel_extractor(waveform.unsqueeze(0))
        log_mel = torch.log(mel_spec + 1e-6)

        # Per-utterance CMVN
        log_mel_norm = (log_mel - log_mel.mean()) / (log_mel.std() + 1e-6)
        delta1 = torchaudio.functional.compute_deltas(log_mel_norm)
        delta2 = torchaudio.functional.compute_deltas(delta1)

        features_3ch = torch.cat([log_mel_norm, delta1, delta2], dim=0)  # [3, 80, 751]
        return features_3ch.unsqueeze(0)  # [1, 3, 80, 751]

    @torch.no_grad()
    def predict_bytes(self, file_bytes: bytes, filename: str) -> dict:
        waveform, duration_sec = self._decode_bytes(file_bytes)
        features = self._extract_features(waveform).to(self.device)

        logits = self.model(features)
        probs = torch.softmax(logits, dim=1)[0]
        prob_bonafide = float(probs[0].item())
        prob_spoof = float(probs[1].item())

        is_spoof = prob_spoof >= self.threshold

        if is_spoof:
            norm_dist = (prob_spoof - self.threshold) / max(1.0 - self.threshold, 1e-6)
            certainty_pct = round(50.0 + min(norm_dist, 1.0) * 49.9, 1)
            verdict_code = "spoof"
            verdict_title = "Terindikasi AI / Deepfake (Spoof)"
            verdict_summary = "Ditemukan pola spektral sintetis yang menyerupai suara buatan AI/TTS."
            risk_level = "Tinggi" if prob_spoof >= 0.70 else "Sedang"
        else:
            norm_dist = (self.threshold - prob_spoof) / max(self.threshold, 1e-6)
            certainty_pct = round(50.0 + min(norm_dist, 1.0) * 49.9, 1)
            verdict_code = "bonafide"
            verdict_title = "Suara Asli / Manusia (Bonafide)"
            verdict_summary = "Karakteristik harmonik alami manusia terdeteksi, tidak ditemukan artefak AI signifikan."
            risk_level = "Aman"

        return {
            "filename": filename,
            "duration_sec": round(duration_sec, 2),
            "verdict_code": verdict_code,
            "verdict_title": verdict_title,
            "verdict_summary": verdict_summary,
            "risk_level": risk_level,
            "certainty_pct": certainty_pct,
            "prob_spoof_pct": round(prob_spoof * 100, 2),
            "prob_bonafide_pct": round(prob_bonafide * 100, 2),
            "threshold_pct": round(self.threshold * 100, 2),
        }