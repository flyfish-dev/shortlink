package server

import (
	"net/http"

	webassets "ai-shortlink/web"
)

func (s *Server) favicon(w http.ResponseWriter, r *http.Request) {
	b, err := webassets.FS.ReadFile("static/brand.svg")
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "image/svg+xml; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=604800")
	_, _ = w.Write(b)
}

func (s *Server) publicBootstrap(w http.ResponseWriter, r *http.Request) {
	st := s.settings(r.Context())
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"installed": st.Installed,
		"settings": map[string]string{
			"app_name":       st.AppName,
			"app_name_zh":    st.AppNameZH,
			"app_name_en":    st.AppNameEN,
			"default_locale": st.DefaultLocale,
		},
		"base_url":            s.publicBaseURL(r),
		"github_auth_enabled": s.githubOAuthConfigured(),
	})
}
