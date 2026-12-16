import os
from flask import Flask, jsonify, render_template, request
from werkzeug.exceptions import RequestEntityTooLarge
from werkzeug.utils import secure_filename
from model_service import DEFAULT_EER_THRESHOLD, DeepfakeAudioDetector

# Batas ukuran agar server (Render 512MB RAM) tetap ringan dan stabil
MAX_FILE_SIZE_MB = 10
MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024
MAX_FILES_PER_BATCH = 10
ALLOWED_EXTENSIONS = {"wav", "flac", "mp3", "ogg", "m4a", "webm"}

app = Flask(__name__)
# Batas total payload request (10 file x 10MB + overhead)
app.config["MAX_CONTENT_LENGTH"] = (MAX_FILES_PER_BATCH * MAX_FILE_SIZE_BYTES) + (5 * 1024 * 1024)

MODEL_PATH = os.environ.get("MODEL_PATH", os.path.join("weights", "final_model.pt"))
EER_THRESHOLD = float(os.environ.get("EER_THRESHOLD", DEFAULT_EER_THRESHOLD))

detector = None


def get_detector() -> DeepfakeAudioDetector:
    global detector
    if detector is None:
        detector = DeepfakeAudioDetector(model_path=MODEL_PATH, threshold=EER_THRESHOLD)
    return detector


def is_allowed_file(filename: str) -> bool:
    return "." in filename and filename.rsplit(".", 1)[1].lower() in ALLOWED_EXTENSIONS


@app.errorhandler(RequestEntityTooLarge)
def handle_large_payload(_error):
    return jsonify({
        "status": "error",
        "message": f"Total ukuran unggahan melebihi batas maksimal ({MAX_FILES_PER_BATCH * MAX_FILE_SIZE_MB} MB).",
    }), 413


@app.route("/", methods=["GET"])
def index():
    return render_template(
        "index.html",
        max_file_size_mb=MAX_FILE_SIZE_MB,
        max_files_per_batch=MAX_FILES_PER_BATCH,
        allowed_extensions=", ".join(sorted(ext.upper() for ext in ALLOWED_EXTENSIONS)),
        eer_threshold=EER_THRESHOLD,
        eer_threshold_pct=round(EER_THRESHOLD * 100, 2),
    )


@app.route("/health", methods=["GET"])
def health():
    return jsonify({"status": "ok", "model": "SEResNet_2D", "threshold": EER_THRESHOLD})


@app.route("/api/predict", methods=["POST"])
def predict():
    uploaded_files = request.files.getlist("audio_files")
    if not uploaded_files or all(f.filename == "" for f in uploaded_files):
        return jsonify({
            "status": "error",
            "message": "Tidak ada file audio yang dipilih. Silakan unggah minimal 1 file audio.",
        }), 400

    valid_files = [f for f in uploaded_files if f.filename != ""]
    if len(valid_files) > MAX_FILES_PER_BATCH:
        return jsonify({
            "status": "error",
            "message": f"Maksimal {MAX_FILES_PER_BATCH} file audio dalam sekali unggah agar server tetap cepat.",
        }), 400

    try:
        model_engine = get_detector()
    except Exception as exc:
        return jsonify({"status": "error", "message": f"Gagal memuat model: {exc}"}), 500

    results = []
    spoof_count = 0
    bonafide_count = 0
    error_count = 0

    for file_storage in valid_files:
        raw_name = file_storage.filename
        safe_name = secure_filename(raw_name) or raw_name

        if not is_allowed_file(raw_name):
            error_count += 1
            results.append({
                "filename": raw_name,
                "status": "error",
                "message": f"Format file tidak didukung. Gunakan: {', '.join(sorted(ALLOWED_EXTENSIONS))}.",
            })
            continue

        file_bytes = file_storage.read()
        size_mb = round(len(file_bytes) / (1024 * 1024), 2)

        if len(file_bytes) == 0:
            error_count += 1
            results.append({
                "filename": raw_name,
                "status": "error",
                "message": "File audio kosong (0 byte).",
            })
            continue

        if len(file_bytes) > MAX_FILE_SIZE_BYTES:
            error_count += 1
            results.append({
                "filename": raw_name,
                "status": "error",
                "size_mb": size_mb,
                "message": f"Ukuran file ({size_mb} MB) melebihi batas maksimal {MAX_FILE_SIZE_MB} MB per audio.",
            })
            continue

        try:
            pred = model_engine.predict_bytes(file_bytes=file_bytes, filename=raw_name)
            pred["status"] = "success"
            pred["size_mb"] = size_mb
            results.append(pred)

            if pred["verdict_code"] == "spoof":
                spoof_count += 1
            else:
                bonafide_count += 1
        except Exception as exc:
            error_count += 1
            results.append({
                "filename": raw_name,
                "status": "error",
                "size_mb": size_mb,
                "message": f"Gagal memproses audio: {str(exc)}",
            })

    return jsonify({
        "status": "success",
        "summary": {
            "total_files": len(valid_files),
            "bonafide_count": bonafide_count,
            "spoof_count": spoof_count,
            "error_count": error_count,
        },
        "results": results,
    })


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    app.run(host="0.0.0.0", port=port, debug=False)