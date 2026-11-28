package android.webkit;
public class WebView extends android.view.ViewGroup {
  public WebView(android.content.Context c){super(c);}
  public WebSettings getSettings(){return null;}
  public void setWebViewClient(WebViewClient c){}
  public void setWebChromeClient(WebChromeClient c){}
  public void loadUrl(String u){}
  public void loadDataWithBaseURL(String b,String d,String m,String e,String h){}
  public void evaluateJavascript(String s, ValueCallback<String> cb){}
  public void destroy(){}
}
