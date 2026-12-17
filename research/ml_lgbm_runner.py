#!/usr/bin/env python3
"""LightGBM regression runner for ml_alpha_engine (stdin JSON -> stdout JSON)."""
import json
import sys
import os


def _safe_correlation(preds, y):
    import numpy as np
    if len(preds) < 2 or len(y) < 2:
        return 0.0
    c = np.corrcoef(preds, y)[0, 1]
    return 0.0 if c != c else float(c)


def run_optuna_tune(X_train, y_train, X_val, y_val, base_params, optuna_trials=50):
    import lightgbm as lgb
    import optuna

    optuna.logging.set_verbosity(optuna.logging.WARNING)
    train_data = lgb.Dataset(X_train, label=y_train)
    val_data = lgb.Dataset(X_val, label=y_val)

    def objective(trial):
        params = {
            "objective": "regression",
            "metric": "rmse",
            "boosting_type": "gbdt",
            "num_leaves": trial.suggest_int("num_leaves", 20, 50),
            "learning_rate": trial.suggest_float("learning_rate", 0.01, 0.1, log=True),
            "feature_fraction": trial.suggest_float("feature_fraction", 0.6, 1.0),
            "bagging_fraction": trial.suggest_float("bagging_fraction", 0.6, 1.0),
            "bagging_freq": trial.suggest_int("bagging_freq", 1, 10),
            "min_child_samples": trial.suggest_int("min_child_samples", 5, 50),
            "reg_alpha": trial.suggest_float("reg_alpha", 1e-8, 10, log=True),
            "reg_lambda": trial.suggest_float("reg_lambda", 1e-8, 10, log=True),
            "verbosity": -1,
            "seed": int(base_params.get("seed", 42)),
        }
        model = lgb.train(
            params,
            train_data,
            num_boost_round=int(base_params.get("n_estimators", 200)),
            valid_sets=[val_data],
            callbacks=[lgb.early_stopping(int(base_params.get("early_stopping_rounds", 30)), verbose=False)],
        )
        preds = model.predict(X_val)
        return _safe_correlation(preds, y_val)

    study = optuna.create_study(direction="maximize")
    study.optimize(objective, n_trials=int(optuna_trials), show_progress_bar=False)
    best = dict(base_params)
    best.update(study.best_params)
    return best, float(study.best_value)


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception as e:
        print(json.dumps({"ok": False, "error": f"invalid stdin json: {e}"}))
        return

    try:
        import numpy as np
        from sklearn.metrics import mean_absolute_error, mean_squared_error, r2_score
        import lightgbm as lgb
    except ImportError as e:
        print(json.dumps({
            "ok": False,
            "error": "lightgbm_missing",
            "detail": str(e),
            "install_hint": "pip install lightgbm scikit-learn numpy"
        }))
        return

    feature_names = payload.get("feature_names") or []
    label_name = payload.get("label_name") or "future_return_5d"
    splits = payload.get("splits") or {}
    params = payload.get("lightgbm") or {}
    save_model = payload.get("save_model") is True
    model_path = payload.get("model_path")
    use_optuna = payload.get("use_optuna") is True
    optuna_trials = int(payload.get("optuna_trials") or params.get("optuna_trials") or 50)

    def build_xy(indices):
        X = []
        y = []
        dates = []
        for idx in indices:
            row = payload["rows"][idx]
            vec = []
            for name in feature_names:
                v = row.get(name)
                if v is None:
                    vec.append(np.nan)
                else:
                    vec.append(float(v))
            X.append(vec)
            y.append(float(row[label_name]))
            dates.append(row.get("date"))
        return np.array(X, dtype=np.float64), np.array(y, dtype=np.float64), dates

    train_idx = splits.get("train") or []
    val_idx = splits.get("validation") or []
    test_idx = splits.get("test") or []

    if len(train_idx) < 30:
        print(json.dumps({"ok": False, "error": "insufficient_train_samples", "n": len(train_idx)}))
        return

    X_train, y_train, _ = build_xy(train_idx)
    X_val, y_val, _ = build_xy(val_idx) if val_idx else (None, None, None)
    X_test, y_test, test_dates = build_xy(test_idx) if test_idx else (None, None, None)

    lgb_params = {
        "objective": "regression",
        "metric": "rmse",
        "verbosity": -1,
        "num_leaves": int(params.get("num_leaves", 31)),
        "learning_rate": float(params.get("learning_rate", 0.05)),
        "feature_fraction": float(params.get("feature_fraction", 0.9)),
        "bagging_fraction": float(params.get("bagging_fraction", 0.8)),
        "bagging_freq": int(params.get("bagging_freq", 1)),
        "min_child_samples": int(params.get("min_child_samples", 20)),
        "reg_alpha": float(params.get("reg_alpha", 0.0)),
        "reg_lambda": float(params.get("reg_lambda", 0.0)),
        "seed": int(params.get("seed", 42)),
    }
    n_estimators = int(params.get("n_estimators", 200))
    early_stop = int(params.get("early_stopping_rounds", 30))

    optuna_meta = {"used": False}
    if use_optuna and X_val is not None and len(y_val) >= 10:
        try:
            import optuna  # noqa: F401
            tuned, best_corr = run_optuna_tune(
                X_train, y_train, X_val, y_val,
                {**params, "n_estimators": n_estimators, "early_stopping_rounds": early_stop},
                optuna_trials=optuna_trials,
            )
            lgb_params.update({
                "num_leaves": int(tuned.get("num_leaves", lgb_params["num_leaves"])),
                "learning_rate": float(tuned.get("learning_rate", lgb_params["learning_rate"])),
                "feature_fraction": float(tuned.get("feature_fraction", lgb_params["feature_fraction"])),
                "bagging_fraction": float(tuned.get("bagging_fraction", lgb_params["bagging_fraction"])),
                "bagging_freq": int(tuned.get("bagging_freq", lgb_params["bagging_freq"])),
                "min_child_samples": int(tuned.get("min_child_samples", lgb_params["min_child_samples"])),
                "reg_alpha": float(tuned.get("reg_alpha", lgb_params["reg_alpha"])),
                "reg_lambda": float(tuned.get("reg_lambda", lgb_params["reg_lambda"])),
            })
            optuna_meta = {
                "used": True,
                "trials": optuna_trials,
                "best_val_correlation": round(best_corr, 6),
                "tuned_params": {k: tuned[k] for k in (
                    "num_leaves", "learning_rate", "feature_fraction", "bagging_fraction",
                    "bagging_freq", "min_child_samples", "reg_alpha", "reg_lambda"
                ) if k in tuned},
            }
        except ImportError:
            optuna_meta = {
                "used": False,
                "error": "optuna_missing",
                "install_hint": "pip install optuna",
            }

    model = lgb.LGBMRegressor(n_estimators=n_estimators, **lgb_params)

    fit_kwargs = {}
    if X_val is not None and len(y_val) >= 5:
        fit_kwargs["eval_set"] = [(X_val, y_val)]
        fit_kwargs["callbacks"] = [lgb.early_stopping(early_stop, verbose=False)]

    model.fit(X_train, y_train, **fit_kwargs)

    def eval_split(X, y, dates):
        if X is None or len(y) < 1:
            return {"rmse": None, "mae": None, "r2": None, "n": 0, "predictions": None}
        pred = model.predict(X)
        rmse = float(np.sqrt(mean_squared_error(y, pred)))
        mae = float(mean_absolute_error(y, pred))
        r2 = float(r2_score(y, pred)) if len(y) >= 2 else None
        residuals = (y - pred).tolist()
        return {
            "rmse": round(rmse, 8),
            "mae": round(mae, 8),
            "r2": round(r2, 6) if r2 is not None else None,
            "n": int(len(y)),
            "predictions": {
                "dates": dates,
                "y_true": [round(float(v), 8) for v in y],
                "y_pred": [round(float(v), 8) for v in pred],
                "residuals": [round(float(v), 8) for v in residuals],
            },
        }

    metrics = {
        "train": eval_split(X_train, y_train, None),
        "validation": eval_split(X_val, y_val, None) if X_val is not None else {"rmse": None, "mae": None, "r2": None, "n": 0},
        "test": eval_split(X_test, y_test, test_dates) if X_test is not None else {"rmse": None, "mae": None, "r2": None, "n": 0},
    }

    importance_gain = model.booster_.feature_importance(importance_type="gain")
    importance_split = model.booster_.feature_importance(importance_type="split")
    total_gain = float(sum(importance_gain)) or 1.0
    feature_importance = []
    for i, name in enumerate(feature_names):
        feature_importance.append({
            "feature": name,
            "gain": round(float(importance_gain[i]), 6),
            "split": int(importance_split[i]),
            "gain_pct": round(float(importance_gain[i]) / total_gain, 6),
        })
    feature_importance.sort(key=lambda x: x["gain"], reverse=True)

    saved_path = None
    if save_model and model_path:
        os.makedirs(os.path.dirname(model_path) or ".", exist_ok=True)
        model.booster_.save_model(model_path)
        saved_path = model_path

    latest_idx = payload.get("latest_index")
    latest_pred = None
    explain_requested = payload.get("explain") is not False
    explainability = None

    if latest_idx is not None:
        row = payload["rows"][latest_idx]
        vec = []
        for name in feature_names:
            v = row.get(name)
            vec.append(float(v) if v is not None else np.nan)
        X_latest = np.array([vec], dtype=np.float64)
        pred = float(model.predict(X_latest)[0])
        latest_pred = {
            "index": latest_idx,
            "date": row.get("date"),
            "predicted_return_5d": round(pred, 8),
            "features": {name: row.get(name) for name in feature_names},
        }

        if explain_requested:
            try:
                contrib = model.predict(X_latest, pred_contrib=True)
                # LightGBM returns shape (1, n_features + 1); last column is bias.
                contrib_row = np.asarray(contrib[0], dtype=np.float64)
                if contrib_row.shape[0] != len(feature_names) + 1:
                    raise RuntimeError(
                        f"unexpected_pred_contrib_shape:{contrib_row.shape}"
                    )
                baseline = float(contrib_row[-1])
                feature_contribs = contrib_row[:-1]
                reconstructed = float(baseline + feature_contribs.sum())
                reconstruction_error = abs(reconstructed - pred)
                contributions = []
                for i, name in enumerate(feature_names):
                    c = float(feature_contribs[i])
                    direction = "positive" if c > 0 else "negative" if c < 0 else "neutral"
                    contributions.append({
                        "feature": name,
                        "feature_value": row.get(name),
                        "contribution": round(c, 8),
                        "direction": direction,
                    })
                contributions.sort(key=lambda x: abs(x["contribution"]), reverse=True)
                top_pos = [c for c in contributions if c["contribution"] > 0][:5]
                top_neg = [c for c in contributions if c["contribution"] < 0][:5]

                # Global mean |contribution| on the OOS test split when available.
                mean_abs = []
                contrib_dist = None
                if X_test is not None and len(y_test) >= 5:
                    test_contrib = model.predict(X_test, pred_contrib=True)
                    test_contrib = np.asarray(test_contrib, dtype=np.float64)
                    feature_part = test_contrib[:, :-1]
                    mean_abs_vals = np.mean(np.abs(feature_part), axis=0)
                    for i, name in enumerate(feature_names):
                        mean_abs.append({
                            "feature": name,
                            "mean_abs_contribution": round(float(mean_abs_vals[i]), 8),
                        })
                    mean_abs.sort(key=lambda x: x["mean_abs_contribution"], reverse=True)
                    flat = feature_part.reshape(-1)
                    contrib_dist = {
                        "p10": round(float(np.percentile(flat, 10)), 8),
                        "p50": round(float(np.percentile(flat, 50)), 8),
                        "p90": round(float(np.percentile(flat, 90)), 8),
                        "mean_abs": round(float(np.mean(np.abs(flat))), 8),
                    }

                residual_distribution = None
                if metrics["test"].get("predictions") and metrics["test"]["predictions"].get("residuals"):
                    res = np.asarray(metrics["test"]["predictions"]["residuals"], dtype=np.float64)
                    residual_distribution = {
                        "mean": round(float(np.mean(res)), 8),
                        "std": round(float(np.std(res)), 8),
                        "p10": round(float(np.percentile(res, 10)), 8),
                        "p50": round(float(np.percentile(res, 50)), 8),
                        "p90": round(float(np.percentile(res, 90)), 8),
                    }

                explainability = {
                    "available": True,
                    "schema_version": "explainability.v1",
                    "global": {
                        "method": "pred_contrib",
                        "feature_importance_gain": feature_importance,
                        "feature_importance_split": [
                            {"feature": item["feature"], "split": item["split"]}
                            for item in feature_importance
                        ],
                        "mean_abs_contribution": mean_abs,
                        "contribution_distribution": contrib_dist,
                        "top_features": [item["feature"] for item in feature_importance[:10]],
                        "unstable_features": [],
                    },
                    "local_latest": {
                        "available": True,
                        "method": "pred_contrib",
                        "symbol": payload.get("symbol"),
                        "prediction_date": row.get("date"),
                        "predicted_return": round(pred, 8),
                        "baseline_value": round(baseline, 8),
                        "contributions": contributions,
                        "contribution_sum": round(float(feature_contribs.sum()), 8),
                        "reconstruction_error": round(reconstruction_error, 10),
                        "top_positive_drivers": top_pos,
                        "top_negative_drivers": top_neg,
                    },
                    "validation": {
                        "residual_distribution": residual_distribution,
                        "calibration": None,
                    },
                }
                if reconstruction_error > 1e-5:
                    explainability["warnings"] = [
                        f"reconstruction_error_above_threshold:{reconstruction_error}"
                    ]
            except TypeError as e:
                explainability = {
                    "available": False,
                    "schema_version": "explainability.v1",
                    "reason": "pred_contrib_unsupported",
                    "detail": str(e),
                }
            except Exception as e:
                explainability = {
                    "available": False,
                    "schema_version": "explainability.v1",
                    "reason": "pred_contrib_failed",
                    "detail": str(e),
                }
        else:
            explainability = {
                "available": False,
                "schema_version": "explainability.v1",
                "reason": "explain_disabled",
            }

    val_residual_std = None
    if metrics["validation"].get("predictions"):
        res = metrics["validation"]["predictions"]["residuals"]
        if res:
            val_residual_std = round(float(np.std(res)), 8)

    best_iter = getattr(model, "best_iteration_", None)
    if best_iter is None or best_iter <= 0:
        best_iter = n_estimators

    print(json.dumps({
        "ok": True,
        "metrics": metrics,
        "feature_importance": feature_importance,
        "label_name": label_name,
        "latest_prediction": latest_pred,
        "explainability": explainability,
        "val_residual_std": val_residual_std,
        "model_path": saved_path,
        "best_iteration": int(best_iter),
        "early_stopping_used": X_val is not None and len(y_val) >= 5,
        "shuffle_used": False,
        "optuna": optuna_meta,
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
